// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ISwapAdapter} from "./interfaces/ISwapAdapter.sol";

interface IBurnable {
    function burn(uint256 amount) external;
}

/// @title FeeBurnRouter
/// @notice Receives the protocol margin of desktop rent and splits it: by default 80% buys back and
/// burns $CLACK and 20% becomes permanent $CLACK liquidity.
/// @dev Works in two stages. Rent is first only counted into reserves, which
/// needs no DEX. Once a pool exists, the keeper turns reserves into burns and
/// liquidity. There is deliberately no function that withdraws funds.
///
/// The API forwards the margin with `accrueAndSplit`. Tokens that arrive by plain
/// transfer, as a direct x402 payment would, are found and split by `sync`, which
/// both execute functions also do first.
contract FeeBurnRouter is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant BPS = 10_000;
    /// @notice The owner can move the split only within these bounds.
    uint16 public constant MIN_BURN_BPS = 5_000;
    uint16 public constant MAX_BURN_BPS = 9_000;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    IERC20 public immutable clack;

    /// @notice Share for buyback and burn. The rest goes to liquidity.
    uint16 public burnBps = 8_000;
    ISwapAdapter public adapter;
    /// @notice May execute buybacks, besides the owner. The caller picks the
    /// slippage limit, so execution cannot be open to everyone.
    address public keeper;

    /// @notice Tokens accepted as rent. Can be added but never removed, so that
    /// counted funds always stay usable.
    mapping(address token => bool) public isPaymentToken;
    mapping(address token => uint256) public burnReserve;
    mapping(address token => uint256) public lpReserve;
    /// @notice All rent ever counted, per token.
    mapping(address token => uint256) public cumulativeRevenue;
    /// @notice Rent turned into permanent liquidity, per token, including the
    /// part that was swapped for the $CLACK side.
    mapping(address token => uint256) public totalLpAllocated;
    /// @notice $CLACK added to permanent liquidity.
    uint256 public totalClackInLp;
    /// @notice $CLACK burned by this contract.
    uint256 public totalBurned;

    event RevenueSplit(address indexed token, uint256 amount, uint256 toBurn, uint256 toLp);
    event BuybackExecuted(address indexed token, uint256 amountIn, uint256 clackBought);
    event ClackBurned(uint256 amount, uint256 totalBurned);
    event LpAllocated(address indexed token, uint256 amount, uint256 tokenPaired, uint256 clackPaired);
    event SplitUpdated(uint16 burnBps, uint16 lpBps);
    event AdapterUpdated(address indexed adapter);
    event KeeperUpdated(address indexed keeper);
    event PaymentTokenAdded(address indexed token);

    error ZeroAddress();
    error ZeroAmount();
    error ZeroMinimum();
    error NotKeeper(address caller);
    error NotAContract(address account);
    error NotPaymentToken(address token);
    error InvalidPaymentToken(address token);
    error SplitOutOfBounds(uint16 burnBps);
    error DeadlinePassed(uint256 deadline);
    error AdapterNotSet();
    error InsufficientReserve(uint256 available, uint256 requested);
    error SlippageExceeded(uint256 received, uint256 minimum);
    error UnexpectedSpend(uint256 spent, uint256 expected);
    error BurnFailed();

    modifier onlyKeeper() {
        if (msg.sender != keeper && msg.sender != owner()) revert NotKeeper(msg.sender);
        _;
    }

    constructor(address owner_, address clack_, address keeper_, address[] memory paymentTokens) Ownable(owner_) {
        if (clack_ == address(0)) revert ZeroAddress();
        if (clack_.code.length == 0) revert NotAContract(clack_);
        clack = IERC20(clack_);
        _setKeeper(keeper_);
        for (uint256 i = 0; i < paymentTokens.length; i++) {
            _addPaymentToken(paymentTokens[i]);
        }
    }

    // --- Counting revenue ------------------------------------------------------

    /// @notice Pulls `amount` of `token` from the caller and splits it.
    /// @return toBurn Added to the burn reserve.
    /// @return toLp Added to the liquidity reserve.
    function accrueAndSplit(address token, uint256 amount)
        external
        nonReentrant
        returns (uint256 toBurn, uint256 toLp)
    {
        _requirePaymentToken(token);
        if (amount == 0) revert ZeroAmount();
        // Count earlier direct payments on their own, then this one. The balance
        // difference is what arrived, even if the token takes a transfer fee.
        _sync(token);
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        if (received == 0) revert ZeroAmount();
        return _split(token, received);
    }

    /// @notice Splits rent that was transferred here directly, as x402 does.
    /// Anyone may call it. Does nothing if everything is already counted.
    function sync(address token) external nonReentrant returns (uint256 toBurn, uint256 toLp) {
        _requirePaymentToken(token);
        return _sync(token);
    }

    /// @notice Balance that is counted in one of the two reserves.
    function trackedReserves(address token) public view returns (uint256) {
        return burnReserve[token] + lpReserve[token];
    }

    /// @notice Rent that arrived but is not split yet.
    function pendingRevenue(address token) public view returns (uint256) {
        if (!isPaymentToken[token]) return 0;
        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 tracked = trackedReserves(token);
        // A rebasing token can shrink below what was counted.
        return balance > tracked ? balance - tracked : 0;
    }

    // --- Spending reserves -----------------------------------------------------

    /// @notice Buys $CLACK with `amountIn` from the burn reserve and burns it.
    /// @param minTokenOut Least $CLACK to accept. Quote it offchain.
    function executeBuybackAndBurn(address token, uint256 amountIn, uint256 minTokenOut, uint256 deadline)
        external
        onlyKeeper
        nonReentrant
        returns (uint256 burned)
    {
        _checkExecution(token, amountIn, deadline);
        if (minTokenOut == 0) revert ZeroMinimum();
        _sync(token);
        _debit(burnReserve, token, amountIn);
        burned = _swap(token, amountIn, minTokenOut, deadline);
        emit BuybackExecuted(token, amountIn, burned);
        _burn(burned);
    }

    /// @notice Turns `amountIn` from the liquidity reserve into permanent
    /// liquidity: half buys $CLACK, which is paired with the other half.
    /// @dev The last two minimums bound the pool price from both sides. Any
    /// token left over returns to the reserve; any $CLACK left over is burned.
    /// @param minTokenOut Least $CLACK to accept for the swapped half.
    /// @param minTokenPaired Least `token` that must enter the pool.
    /// @param minClackPaired Least $CLACK that must enter the pool.
    function allocateLp(
        address token,
        uint256 amountIn,
        uint256 minTokenOut,
        uint256 minTokenPaired,
        uint256 minClackPaired,
        uint256 deadline
    ) external onlyKeeper nonReentrant returns (uint256 tokenPaired, uint256 clackPaired) {
        _checkExecution(token, amountIn, deadline);
        if (amountIn < 2) revert ZeroAmount();
        if (minTokenOut == 0 || minTokenPaired == 0 || minClackPaired == 0) revert ZeroMinimum();
        _sync(token);
        _debit(lpReserve, token, amountIn);

        uint256 half = amountIn / 2;
        uint256 bought = _swap(token, half, minTokenOut, deadline);
        (tokenPaired, clackPaired) =
            _pair(token, amountIn - half, bought, minTokenPaired, minClackPaired, deadline);

        uint256 unused = amountIn - half - tokenPaired;
        lpReserve[token] += unused;
        totalLpAllocated[token] += amountIn - unused;
        totalClackInLp += clackPaired;
        emit LpAllocated(token, amountIn - unused, tokenPaired, clackPaired);
        if (bought > clackPaired) _burn(bought - clackPaired);
    }

    /// @notice Burns any $CLACK held here, such as pool fees or donations.
    function burnHeldClack() external nonReentrant returns (uint256 amount) {
        amount = clack.balanceOf(address(this));
        if (amount == 0) revert ZeroAmount();
        _burn(amount);
    }

    // --- Settings --------------------------------------------------------------

    /// @notice Changes the split for revenue counted from now on.
    function setBurnBps(uint16 burnBps_) external onlyOwner {
        if (burnBps_ < MIN_BURN_BPS || burnBps_ > MAX_BURN_BPS) revert SplitOutOfBounds(burnBps_);
        burnBps = burnBps_;
        emit SplitUpdated(burnBps_, BPS - burnBps_);
    }

    /// @notice Sets the DEX adapter. It handles funds, so the owner should be a
    /// multisig. Zero pauses execution while revenue keeps being counted.
    function setAdapter(address adapter_) external onlyOwner {
        if (adapter_ != address(0) && adapter_.code.length == 0) revert NotAContract(adapter_);
        adapter = ISwapAdapter(adapter_);
        emit AdapterUpdated(adapter_);
    }

    function setKeeper(address keeper_) external onlyOwner {
        _setKeeper(keeper_);
    }

    function addPaymentToken(address token) external onlyOwner {
        _addPaymentToken(token);
    }

    // --- Internals ---------------------------------------------------------------

    function _setKeeper(address keeper_) private {
        if (keeper_ == address(0)) revert ZeroAddress();
        keeper = keeper_;
        emit KeeperUpdated(keeper_);
    }

    function _addPaymentToken(address token) private {
        if (token == address(0)) revert ZeroAddress();
        if (token.code.length == 0) revert NotAContract(token);
        // $CLACK itself is burned directly, see burnHeldClack.
        if (token == address(clack) || isPaymentToken[token]) revert InvalidPaymentToken(token);
        isPaymentToken[token] = true;
        emit PaymentTokenAdded(token);
    }

    function _requirePaymentToken(address token) private view {
        if (!isPaymentToken[token]) revert NotPaymentToken(token);
    }

    function _checkExecution(address token, uint256 amountIn, uint256 deadline) private view {
        _requirePaymentToken(token);
        if (amountIn == 0) revert ZeroAmount();
        if (block.timestamp > deadline) revert DeadlinePassed(deadline);
        if (address(adapter) == address(0)) revert AdapterNotSet();
    }

    function _sync(address token) private returns (uint256 toBurn, uint256 toLp) {
        uint256 pending = pendingRevenue(token);
        if (pending > 0) return _split(token, pending);
    }

    /// @dev The rounding remainder goes to liquidity, so the parts always add up.
    function _split(address token, uint256 amount) private returns (uint256 toBurn, uint256 toLp) {
        toBurn = Math.mulDiv(amount, burnBps, BPS);
        toLp = amount - toBurn;
        burnReserve[token] += toBurn;
        lpReserve[token] += toLp;
        cumulativeRevenue[token] += amount;
        emit RevenueSplit(token, amount, toBurn, toLp);
    }

    function _debit(mapping(address => uint256) storage reserve, address token, uint256 amount) private {
        uint256 available = reserve[token];
        if (amount > available) revert InsufficientReserve(available, amount);
        reserve[token] = available - amount;
    }

    /// @dev Returns the $CLACK that really arrived.
    function _swap(address token, uint256 amountIn, uint256 minOut, uint256 deadline)
        private
        returns (uint256 received)
    {
        uint256 tokenBefore = IERC20(token).balanceOf(address(this));
        uint256 clackBefore = clack.balanceOf(address(this));

        IERC20(token).forceApprove(address(adapter), amountIn);
        adapter.swapForClack(token, amountIn, minOut, deadline);
        IERC20(token).forceApprove(address(adapter), 0);

        uint256 spent = tokenBefore - IERC20(token).balanceOf(address(this));
        if (spent != amountIn) revert UnexpectedSpend(spent, amountIn);
        received = clack.balanceOf(address(this)) - clackBefore;
        if (received < minOut) revert SlippageExceeded(received, minOut);
    }

    function _pair(
        address token,
        uint256 tokenAmount,
        uint256 clackAmount,
        uint256 minToken,
        uint256 minClack,
        uint256 deadline
    ) private returns (uint256 tokenUsed, uint256 clackUsed) {
        uint256 tokenBefore = IERC20(token).balanceOf(address(this));
        uint256 clackBefore = clack.balanceOf(address(this));

        IERC20(token).forceApprove(address(adapter), tokenAmount);
        clack.forceApprove(address(adapter), clackAmount);
        adapter.addPermanentLiquidity(token, tokenAmount, clackAmount, minToken, minClack, deadline);
        IERC20(token).forceApprove(address(adapter), 0);
        clack.forceApprove(address(adapter), 0);

        tokenUsed = tokenBefore - IERC20(token).balanceOf(address(this));
        clackUsed = clackBefore - clack.balanceOf(address(this));
        if (tokenUsed < minToken) revert SlippageExceeded(tokenUsed, minToken);
        if (clackUsed < minClack) revert SlippageExceeded(clackUsed, minClack);
    }

    /// @dev Uses the token's own burn if it has one, else the dead address.
    function _burn(uint256 amount) private {
        uint256 before = clack.balanceOf(address(this));
        try IBurnable(address(clack)).burn(amount) {} catch {}
        if (clack.balanceOf(address(this)) == before) clack.safeTransfer(DEAD, amount);
        if (clack.balanceOf(address(this)) != before - amount) revert BurnFailed();
        totalBurned += amount;
        emit ClackBurned(amount, totalBurned);
    }
}
