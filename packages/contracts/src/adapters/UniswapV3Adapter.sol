// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ISwapAdapter} from "../interfaces/ISwapAdapter.sol";
import {INonfungiblePositionManager, ISwapRouter02, IUniswapV3Factory} from "../interfaces/IUniswapV3.sol";

/// @title UniswapV3Adapter
/// @notice Runs FeeBurnRouter's buybacks and liquidity on Uniswap v3.
/// @dev Holds one full-range position per pool. No function can transfer a
/// position or remove its liquidity, which is what makes it permanent.
contract UniswapV3Adapter is ISwapAdapter, Ownable2Step {
    using SafeERC20 for IERC20;

    int24 private constant MAX_TICK = 887_272;
    uint256 private constant ADDRESS_BYTES = 20;
    uint256 private constant HOP_BYTES = 23;

    address public immutable feeRouter;
    IERC20 public immutable clack;
    ISwapRouter02 public immutable swapRouter;
    INonfungiblePositionManager public immutable positions;

    /// @notice Uniswap path from a token to $CLACK: token, fee, token, fee, …, $CLACK.
    mapping(address token => bytes) public swapPath;
    /// @notice Fee tier of the token/$CLACK pool that receives liquidity.
    mapping(address token => uint24) public lpFee;
    /// @notice Permanent position per token and fee tier, or 0.
    mapping(address token => mapping(uint24 fee => uint256)) public positionOf;

    event RouteUpdated(address indexed token, bytes path, uint24 lpFee);
    event LiquidityLocked(address indexed token, uint256 indexed positionId, uint256 tokenUsed, uint256 clackUsed);
    event PoolFeesCollected(address indexed token, uint256 tokenAmount, uint256 clackAmount);

    error ZeroAddress();
    error NotFeeRouter(address caller);
    error InvalidPath();
    error InvalidFee(uint24 fee);
    error NoRoute(address token);
    error NoPosition(address token, uint24 fee);
    error DeadlinePassed(uint256 deadline);

    modifier onlyFeeRouter() {
        if (msg.sender != feeRouter) revert NotFeeRouter(msg.sender);
        _;
    }

    constructor(address owner_, address feeRouter_, address clack_, address swapRouter_, address positions_)
        Ownable(owner_)
    {
        if (
            feeRouter_ == address(0) || clack_ == address(0) || swapRouter_ == address(0) || positions_ == address(0)
        ) revert ZeroAddress();
        feeRouter = feeRouter_;
        clack = IERC20(clack_);
        swapRouter = ISwapRouter02(swapRouter_);
        positions = INonfungiblePositionManager(positions_);
    }

    /// @notice Sets how `token` is sold for $CLACK and which pool gets liquidity.
    function setRoute(address token, bytes calldata path, uint24 lpFee_) external onlyOwner {
        if (path.length < ADDRESS_BYTES + HOP_BYTES || (path.length - ADDRESS_BYTES) % HOP_BYTES != 0) {
            revert InvalidPath();
        }
        address first = address(bytes20(path[:ADDRESS_BYTES]));
        address last = address(bytes20(path[path.length - ADDRESS_BYTES:]));
        if (first != token || token == address(clack) || last != address(clack)) revert InvalidPath();
        if (_tickSpacing(lpFee_) == 0) revert InvalidFee(lpFee_);
        swapPath[token] = path;
        lpFee[token] = lpFee_;
        emit RouteUpdated(token, path, lpFee_);
    }

    /// @inheritdoc ISwapAdapter
    function swapForClack(address tokenIn, uint256 amountIn, uint256 minAmountOut, uint256 deadline)
        external
        onlyFeeRouter
        returns (uint256)
    {
        // SwapRouter02 has no deadline of its own.
        if (block.timestamp > deadline) revert DeadlinePassed(deadline);
        bytes memory path = swapPath[tokenIn];
        if (path.length == 0) revert NoRoute(tokenIn);
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenIn).forceApprove(address(swapRouter), amountIn);
        return swapRouter.exactInput(
            ISwapRouter02.ExactInputParams({
                path: path, recipient: msg.sender, amountIn: amountIn, amountOutMinimum: minAmountOut
            })
        );
    }

    /// @inheritdoc ISwapAdapter
    function addPermanentLiquidity(
        address token,
        uint256 tokenAmount,
        uint256 clackAmount,
        uint256 minToken,
        uint256 minClack,
        uint256 deadline
    ) external onlyFeeRouter returns (uint256 tokenUsed, uint256 clackUsed) {
        uint24 fee = lpFee[token];
        if (fee == 0) revert NoRoute(token);
        IERC20(token).safeTransferFrom(msg.sender, address(this), tokenAmount);
        clack.safeTransferFrom(msg.sender, address(this), clackAmount);
        IERC20(token).forceApprove(address(positions), tokenAmount);
        clack.forceApprove(address(positions), clackAmount);

        // Uniswap orders the two tokens of a pool by address.
        bool tokenFirst = token < address(clack);
        INonfungiblePositionManager.IncreaseLiquidityParams memory p = INonfungiblePositionManager
            .IncreaseLiquidityParams({
            tokenId: positionOf[token][fee],
            amount0Desired: tokenFirst ? tokenAmount : clackAmount,
            amount1Desired: tokenFirst ? clackAmount : tokenAmount,
            amount0Min: tokenFirst ? minToken : minClack,
            amount1Min: tokenFirst ? minClack : minToken,
            deadline: deadline
        });
        uint256 used0;
        uint256 used1;
        if (p.tokenId == 0) {
            (p.tokenId, used0, used1) = _mint(token, fee, tokenFirst, p);
            positionOf[token][fee] = p.tokenId;
        } else {
            (, used0, used1) = positions.increaseLiquidity(p);
        }
        (tokenUsed, clackUsed) = tokenFirst ? (used0, used1) : (used1, used0);

        IERC20(token).forceApprove(address(positions), 0);
        clack.forceApprove(address(positions), 0);
        if (tokenAmount > tokenUsed) IERC20(token).safeTransfer(msg.sender, tokenAmount - tokenUsed);
        if (clackAmount > clackUsed) clack.safeTransfer(msg.sender, clackAmount - clackUsed);
        emit LiquidityLocked(token, p.tokenId, tokenUsed, clackUsed);
    }

    /// @notice Sends a position's trading fees to FeeBurnRouter, where they
    /// count as revenue. Anyone may call it.
    function collectPoolFees(address token, uint24 fee) external returns (uint256 tokenAmount, uint256 clackAmount) {
        uint256 id = positionOf[token][fee];
        if (id == 0) revert NoPosition(token, fee);
        (uint256 amount0, uint256 amount1) = positions.collect(
            INonfungiblePositionManager.CollectParams(id, feeRouter, type(uint128).max, type(uint128).max)
        );
        (tokenAmount, clackAmount) = token < address(clack) ? (amount0, amount1) : (amount1, amount0);
        emit PoolFeesCollected(token, tokenAmount, clackAmount);
    }

    function _mint(
        address token,
        uint24 fee,
        bool tokenFirst,
        INonfungiblePositionManager.IncreaseLiquidityParams memory p
    ) private returns (uint256 id, uint256 used0, uint256 used1) {
        int24 spacing = _tickSpacing(fee);
        int24 maxTick = MAX_TICK - (MAX_TICK % spacing);
        (id,, used0, used1) = positions.mint(
            INonfungiblePositionManager.MintParams({
                token0: tokenFirst ? token : address(clack),
                token1: tokenFirst ? address(clack) : token,
                fee: fee,
                tickLower: -maxTick,
                tickUpper: maxTick,
                amount0Desired: p.amount0Desired,
                amount1Desired: p.amount1Desired,
                amount0Min: p.amount0Min,
                amount1Min: p.amount1Min,
                recipient: address(this),
                deadline: p.deadline
            })
        );
    }

    function _tickSpacing(uint24 fee) private view returns (int24) {
        return IUniswapV3Factory(positions.factory()).feeAmountTickSpacing(fee);
    }
}
