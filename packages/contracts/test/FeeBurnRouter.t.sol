// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Test} from "forge-std/Test.sol";
import {FeeBurnRouter as Router} from "../src/FeeBurnRouter.sol";
import {MockAdapter} from "./mocks/MockAdapter.sol";
import {
    BurnableClack, FakeBurnClack, FalseToken, FeeToken, MockToken, NoReturnToken, PartialBurnClack
} from "./mocks/Tokens.sol";

contract FeeBurnRouterTest is Test {
    Router router;
    MockAdapter adapter;
    BurnableClack clack;
    MockToken usdc;
    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address payer = makeAddr("payer");
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;

    function setUp() public {
        clack = new BurnableClack();
        usdc = new MockToken(6);
        (router, adapter) = _deploy(address(clack), address(usdc));
    }

    function _deploy(address clack_, address token) internal returns (Router r, MockAdapter a) {
        address[] memory tokens = new address[](1);
        tokens[0] = token;
        r = new Router(owner, clack_, keeper, tokens);
        a = new MockAdapter(clack_);
        vm.prank(owner);
        r.setAdapter(address(a));
    }

    /// @dev What x402 does: a plain transfer that never calls the router.
    function _payDirectly(uint256 amount) internal {
        usdc.mint(payer, amount);
        vm.prank(payer);
        usdc.transfer(address(router), amount);
    }

    function _accrue(uint256 amount) internal returns (uint256 toBurn, uint256 toLp) {
        usdc.mint(payer, amount);
        vm.startPrank(payer);
        usdc.approve(address(router), amount);
        (toBurn, toLp) = router.accrueAndSplit(address(usdc), amount);
        vm.stopPrank();
    }

    function _assertAllCounted(address token) internal view {
        assertEq(router.trackedReserves(token), IERC20(token).balanceOf(address(router)), "dust");
        assertEq(router.pendingRevenue(token), 0, "pending");
    }

    // --- Splitting -----------------------------------------------------------------

    function test_AccrueSplits80To20() public {
        usdc.mint(payer, 100_000);
        vm.startPrank(payer);
        usdc.approve(address(router), 100_000);
        vm.expectEmit(address(router));
        emit Router.RevenueSplit(address(usdc), 100_000, 80_000, 20_000);
        (uint256 toBurn, uint256 toLp) = router.accrueAndSplit(address(usdc), 100_000);
        assertEq(toBurn, 80_000);
        assertEq(toLp, 20_000);
        assertEq(router.burnReserve(address(usdc)), 80_000);
        assertEq(router.lpReserve(address(usdc)), 20_000);
        assertEq(router.cumulativeRevenue(address(usdc)), 100_000);
        _assertAllCounted(address(usdc));
    }

    function test_SyncCountsDirectX402Payments() public {
        _payDirectly(100_000);
        _payDirectly(75_000);
        assertEq(router.trackedReserves(address(usdc)), 0);
        assertEq(router.pendingRevenue(address(usdc)), 175_000);
        vm.expectEmit(address(router));
        emit Router.RevenueSplit(address(usdc), 175_000, 140_000, 35_000);
        router.sync(address(usdc)); // Anyone.
        assertEq(router.burnReserve(address(usdc)), 140_000);
        assertEq(router.lpReserve(address(usdc)), 35_000);
        _assertAllCounted(address(usdc));
    }

    function test_SyncTwiceCountsOnce() public {
        _payDirectly(100_000);
        router.sync(address(usdc));
        vm.recordLogs();
        (uint256 toBurn, uint256 toLp) = router.sync(address(usdc));
        assertEq(toBurn + toLp, 0);
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(router.cumulativeRevenue(address(usdc)), 100_000);
    }

    function test_AccrueAlsoCountsEarlierDirectPayments() public {
        _payDirectly(10);
        (uint256 toBurn, uint256 toLp) = _accrue(100);
        // Only the caller's own payment is reported back.
        assertEq(toBurn + toLp, 100);
        assertEq(router.cumulativeRevenue(address(usdc)), 110);
        _assertAllCounted(address(usdc));
    }

    function testFuzz_AccrueLeavesNoDust(uint256 amount, uint16 bps) public {
        amount = bound(amount, 1, type(uint256).max);
        bps = uint16(bound(bps, router.MIN_BURN_BPS(), router.MAX_BURN_BPS()));
        vm.prank(owner);
        router.setBurnBps(bps);
        (uint256 toBurn, uint256 toLp) = _accrue(amount);
        assertEq(toBurn + toLp, amount);
        // Exact floor division, written so that it cannot overflow.
        assertEq(toBurn, amount / 10_000 * bps + amount % 10_000 * bps / 10_000);
        _assertAllCounted(address(usdc));
    }

    function testFuzz_MixedPaymentsLeaveNoDust(uint96[8] calldata amounts, uint8 direct, uint8 syncAfter) public {
        uint256 total;
        for (uint256 i = 0; i < amounts.length; i++) {
            if (amounts[i] == 0) continue;
            total += amounts[i];
            if (direct >> i & 1 == 1) _payDirectly(amounts[i]);
            else _accrue(amounts[i]);
            if (syncAfter >> i & 1 == 1) router.sync(address(usdc));
        }
        router.sync(address(usdc));
        assertEq(router.cumulativeRevenue(address(usdc)), total);
        assertEq(router.trackedReserves(address(usdc)), total);
        _assertAllCounted(address(usdc));
    }

    function test_SplitChangeOnlyAffectsLaterRevenue() public {
        _accrue(1000);
        vm.expectEmit(address(router));
        emit Router.SplitUpdated(5000, 5000);
        vm.prank(owner);
        router.setBurnBps(5000);
        assertEq(router.burnReserve(address(usdc)), 800);
        _accrue(1000);
        assertEq(router.burnReserve(address(usdc)), 1300);
    }

    function testFuzz_SplitStaysInBounds(uint16 bps) public {
        vm.assume(bps < 5000 || bps > 9000);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Router.SplitOutOfBounds.selector, bps));
        router.setBurnBps(bps);
    }

    // --- Token edge cases -------------------------------------------------------------

    function test_CountsWhatArrivesFromFeeOnTransferTokens() public {
        FeeToken token = new FeeToken();
        vm.prank(owner);
        router.addPaymentToken(address(token));
        token.mint(payer, 1000);
        vm.startPrank(payer);
        token.approve(address(router), 1000);
        router.accrueAndSplit(address(token), 1000);
        assertEq(router.cumulativeRevenue(address(token)), 990);
        _assertAllCounted(address(token));
    }

    function test_HandlesTokensThatReturnNothing() public {
        NoReturnToken token = new NoReturnToken();
        vm.prank(owner);
        router.addPaymentToken(address(token));
        token.mint(payer, 1000);
        vm.startPrank(payer);
        token.approve(address(router), 1000);
        router.accrueAndSplit(address(token), 1000);
        vm.stopPrank();
        // Twice, because this token refuses to replace a leftover allowance.
        vm.startPrank(keeper);
        router.executeBuybackAndBurn(address(token), 300, 1, block.timestamp);
        router.executeBuybackAndBurn(address(token), 500, 1, block.timestamp);
        router.allocateLp(address(token), 200, 1, 1, 1, block.timestamp);
        assertEq(router.trackedReserves(address(token)), 0);
        assertEq(token.allowance(address(router), address(adapter)), 0);
    }

    function test_RevertWhen_TokenReturnsFalse() public {
        FalseToken token = new FalseToken();
        vm.prank(owner);
        router.addPaymentToken(address(token));
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(token)));
        router.accrueAndSplit(address(token), 100);
        assertEq(router.trackedReserves(address(token)), 0);
    }

    function test_SyncSurvivesANegativeRebase() public {
        _accrue(1000);
        usdc.shrink(address(router), 100);
        assertEq(router.pendingRevenue(address(usdc)), 0);
        (uint256 toBurn, uint256 toLp) = router.sync(address(usdc));
        assertEq(toBurn + toLp, 0);
        _payDirectly(150); // Only what exceeds the counted amount is new.
        assertEq(router.pendingRevenue(address(usdc)), 50);
    }

    function test_RevertWhen_TokenIsNotAccepted() public {
        MockToken other = new MockToken(18);
        other.mint(address(router), 5);
        bytes memory expected = abi.encodeWithSelector(Router.NotPaymentToken.selector, address(other));
        vm.expectRevert(expected);
        router.sync(address(other));
        vm.expectRevert(expected);
        router.accrueAndSplit(address(other), 1);
        vm.prank(keeper);
        vm.expectRevert(expected);
        router.executeBuybackAndBurn(address(other), 1, 1, block.timestamp);
        // Once accepted, money that came earlier is counted.
        vm.prank(owner);
        router.addPaymentToken(address(other));
        router.sync(address(other));
        assertEq(router.trackedReserves(address(other)), 5);
    }

    function test_RevertWhen_AccruingNothing() public {
        vm.expectRevert(Router.ZeroAmount.selector);
        router.accrueAndSplit(address(usdc), 0);
    }

    // --- Buyback and burn ---------------------------------------------------------------

    function test_BuysBackAndBurns() public {
        _payDirectly(1000); // Synced by the call itself.
        vm.expectEmit(address(router));
        emit Router.BuybackExecuted(address(usdc), 800, 2400);
        vm.expectEmit(address(router));
        emit Router.ClackBurned(2400, 2400);
        vm.prank(keeper);
        assertEq(router.executeBuybackAndBurn(address(usdc), 800, 2400, block.timestamp), 2400);
        assertEq(router.totalBurned(), 2400);
        assertEq(clack.totalSupply(), 0); // Really burned, not just moved.
        assertEq(router.burnReserve(address(usdc)), 0);
        assertEq(router.lpReserve(address(usdc)), 200);
        assertEq(usdc.allowance(address(router), address(adapter)), 0);
        _assertAllCounted(address(usdc));
    }

    function test_RevertWhen_MinimumIsZero() public {
        _accrue(1000);
        vm.startPrank(keeper);
        vm.expectRevert(Router.ZeroMinimum.selector);
        router.executeBuybackAndBurn(address(usdc), 100, 0, block.timestamp);
        vm.expectRevert(Router.ZeroMinimum.selector);
        router.allocateLp(address(usdc), 100, 0, 1, 1, block.timestamp);
        vm.expectRevert(Router.ZeroMinimum.selector);
        router.allocateLp(address(usdc), 100, 1, 0, 1, block.timestamp);
        vm.expectRevert(Router.ZeroMinimum.selector);
        router.allocateLp(address(usdc), 100, 1, 1, 0, block.timestamp);
    }

    function testFuzz_RevertWhen_DeadlinePassed(uint256 late) public {
        late = bound(late, 1, 365 days);
        _accrue(1000);
        uint256 deadline = block.timestamp;
        vm.warp(deadline + late);
        vm.startPrank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Router.DeadlinePassed.selector, deadline));
        router.executeBuybackAndBurn(address(usdc), 100, 1, deadline);
        vm.expectRevert(abi.encodeWithSelector(Router.DeadlinePassed.selector, deadline));
        router.allocateLp(address(usdc), 100, 1, 1, 1, deadline);
    }

    function testFuzz_EnforcesSlippage(uint96 amount, uint256 minOut) public {
        amount = uint96(bound(amount, 1, type(uint96).max));
        minOut = bound(minOut, 1, type(uint128).max);
        _accrue(uint256(amount) * 2);
        uint256 out = uint256(amount) * 3;
        vm.prank(keeper);
        if (out < minOut) vm.expectRevert(abi.encodeWithSelector(Router.SlippageExceeded.selector, out, minOut));
        router.executeBuybackAndBurn(address(usdc), amount, minOut, block.timestamp);
        assertEq(router.totalBurned(), out < minOut ? 0 : out);
    }

    function test_DoesNotTrustTheAdaptersWord() public {
        _accrue(1000);
        adapter.set(MockAdapter.Mode.Lies);
        vm.startPrank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Router.SlippageExceeded.selector, 150, 300));
        router.executeBuybackAndBurn(address(usdc), 100, 300, block.timestamp);
        adapter.set(MockAdapter.Mode.Underspends);
        vm.expectRevert(abi.encodeWithSelector(Router.UnexpectedSpend.selector, 99, 100));
        router.executeBuybackAndBurn(address(usdc), 100, 300, block.timestamp);
    }

    function test_BlocksReentrancy() public {
        _accrue(1000);
        clack.mint(address(router), 5);
        vm.startPrank(keeper);
        for (uint256 mode = 3; mode <= 4; mode++) {
            adapter.set(MockAdapter.Mode(mode));
            vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
            router.executeBuybackAndBurn(address(usdc), 100, 1, block.timestamp);
        }
    }

    function test_CannotSpendTheOtherReserve() public {
        _accrue(1000);
        vm.startPrank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Router.InsufficientReserve.selector, 800, 801));
        router.executeBuybackAndBurn(address(usdc), 801, 1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(Router.InsufficientReserve.selector, 200, 201));
        router.allocateLp(address(usdc), 201, 1, 1, 1, block.timestamp);
        vm.expectRevert(Router.ZeroAmount.selector);
        router.executeBuybackAndBurn(address(usdc), 0, 1, block.timestamp);
        vm.expectRevert(Router.ZeroAmount.selector);
        router.allocateLp(address(usdc), 1, 1, 1, 1, block.timestamp);
    }

    function test_CountsRevenueBeforeAnyPoolExists() public {
        vm.prank(owner);
        router.setAdapter(address(0));
        _payDirectly(1000);
        router.sync(address(usdc));
        assertEq(router.burnReserve(address(usdc)), 800);
        vm.prank(keeper);
        vm.expectRevert(Router.AdapterNotSet.selector);
        router.executeBuybackAndBurn(address(usdc), 100, 1, block.timestamp);
    }

    function test_UsesDeadAddressWhenClackCannotBurn() public {
        MockToken plain = new MockToken(18);
        FakeBurnClack fake = new FakeBurnClack();
        address[2] memory tokens = [address(plain), address(fake)];
        for (uint256 i = 0; i < 2; i++) {
            (Router r,) = _deploy(tokens[i], address(usdc));
            usdc.mint(address(r), 1000);
            vm.prank(keeper);
            r.executeBuybackAndBurn(address(usdc), 800, 1, block.timestamp);
            assertEq(IERC20(tokens[i]).balanceOf(DEAD), 2400);
            assertEq(r.totalBurned(), 2400);
        }
    }

    function test_RevertWhen_ClackBurnsTheWrongAmount() public {
        (Router r,) = _deploy(address(new PartialBurnClack()), address(usdc));
        usdc.mint(address(r), 1000);
        vm.prank(keeper);
        vm.expectRevert(Router.BurnFailed.selector);
        r.executeBuybackAndBurn(address(usdc), 800, 1, block.timestamp);
    }

    function test_AnyoneCanBurnHeldClack() public {
        vm.expectRevert(Router.ZeroAmount.selector);
        router.burnHeldClack();
        clack.mint(address(router), 77);
        router.burnHeldClack();
        assertEq(router.totalBurned(), 77);
        assertEq(clack.totalSupply(), 0);
    }

    // --- Liquidity ------------------------------------------------------------------------

    function test_AllocatesLiquidity() public {
        _accrue(1000);
        vm.expectEmit(address(router));
        emit Router.LpAllocated(address(usdc), 200, 100, 300);
        vm.prank(keeper);
        router.allocateLp(address(usdc), 200, 300, 100, 300, block.timestamp);
        assertEq(router.lpReserve(address(usdc)), 0);
        assertEq(router.burnReserve(address(usdc)), 800);
        assertEq(router.totalLpAllocated(address(usdc)), 200);
        assertEq(router.totalClackInLp(), 300);
        assertEq(router.totalBurned(), 0);
        _assertAllCounted(address(usdc));
    }

    function test_KeepsUnusedTokenAndBurnsUnusedClack() public {
        _accrue(1000);
        adapter.setUsed(9000, 8000);
        vm.prank(keeper);
        router.allocateLp(address(usdc), 200, 300, 90, 240, block.timestamp);
        assertEq(router.lpReserve(address(usdc)), 10);
        assertEq(router.totalLpAllocated(address(usdc)), 190);
        assertEq(router.totalClackInLp(), 240);
        assertEq(router.totalBurned(), 60);
        assertEq(clack.balanceOf(address(router)), 0);
        assertEq(clack.allowance(address(router), address(adapter)), 0);
        _assertAllCounted(address(usdc));
    }

    function test_BoundsThePoolPriceFromBothSides() public {
        _accrue(1000);
        vm.startPrank(keeper);
        adapter.setUsed(9000, 10_000);
        vm.expectRevert(abi.encodeWithSelector(Router.SlippageExceeded.selector, 90, 95));
        router.allocateLp(address(usdc), 200, 300, 95, 285, block.timestamp);
        adapter.setUsed(10_000, 9000);
        vm.expectRevert(abi.encodeWithSelector(Router.SlippageExceeded.selector, 270, 285));
        router.allocateLp(address(usdc), 200, 300, 95, 285, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(Router.SlippageExceeded.selector, 300, 301));
        router.allocateLp(address(usdc), 200, 301, 95, 285, block.timestamp);
    }

    function testFuzz_AllocationKeepsBooksExact(uint96 revenue, uint96 amount, uint16 tokenBps, uint16 clackBps)
        public
    {
        revenue = uint96(bound(revenue, 100, type(uint96).max));
        _accrue(revenue);
        uint256 reserve = router.lpReserve(address(usdc));
        amount = uint96(bound(amount, 4, reserve)); // Below 4, half of a side rounds to nothing.
        adapter.setUsed(bound(tokenBps, 5000, 10_000), bound(clackBps, 5000, 10_000));
        vm.prank(keeper);
        router.allocateLp(address(usdc), amount, 1, 1, 1, block.timestamp);
        assertEq(router.lpReserve(address(usdc)) + router.totalLpAllocated(address(usdc)), reserve);
        assertEq(router.totalClackInLp() + router.totalBurned(), uint256(amount / 2) * 3);
        assertEq(clack.balanceOf(address(router)), 0);
        _assertAllCounted(address(usdc));
    }

    // --- Access and settings -----------------------------------------------------------------

    function testFuzz_OnlyKeeperOrOwnerExecutes(address caller) public {
        vm.assume(caller != keeper && caller != owner);
        _accrue(1000);
        vm.startPrank(caller);
        vm.expectRevert(abi.encodeWithSelector(Router.NotKeeper.selector, caller));
        router.executeBuybackAndBurn(address(usdc), 1, 1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(Router.NotKeeper.selector, caller));
        router.allocateLp(address(usdc), 2, 1, 1, 1, block.timestamp);
    }

    function test_OwnerCanExecuteToo() public {
        _accrue(1000);
        vm.prank(owner);
        router.executeBuybackAndBurn(address(usdc), 1, 1, block.timestamp);
    }

    function test_OnlyOwnerChangesSettings() public {
        bytes memory expected = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, keeper);
        vm.startPrank(keeper);
        vm.expectRevert(expected);
        router.setBurnBps(6000);
        vm.expectRevert(expected);
        router.setAdapter(address(0));
        vm.expectRevert(expected);
        router.setKeeper(payer);
        vm.expectRevert(expected);
        router.addPaymentToken(address(clack));
    }

    function test_RejectsBadSettings() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(Router.NotAContract.selector, payer));
        router.setAdapter(payer);
        vm.expectRevert(Router.ZeroAddress.selector);
        router.setKeeper(address(0));
        vm.expectRevert(abi.encodeWithSelector(Router.InvalidPaymentToken.selector, address(clack)));
        router.addPaymentToken(address(clack));
        vm.expectRevert(abi.encodeWithSelector(Router.InvalidPaymentToken.selector, address(usdc)));
        router.addPaymentToken(address(usdc));
        vm.expectRevert(abi.encodeWithSelector(Router.NotAContract.selector, payer));
        router.addPaymentToken(payer);
        vm.expectRevert(Router.ZeroAddress.selector);
        router.addPaymentToken(address(0));
        vm.expectRevert(Router.ZeroAddress.selector);
        new Router(owner, address(0), keeper, new address[](0));
        vm.expectRevert(abi.encodeWithSelector(Router.NotAContract.selector, payer));
        new Router(owner, payer, keeper, new address[](0));
    }

    function test_OwnershipMovesInTwoSteps() public {
        vm.prank(owner);
        router.transferOwnership(payer);
        assertEq(router.owner(), owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        router.acceptOwnership();
        vm.prank(payer);
        router.acceptOwnership();
        assertEq(router.owner(), payer);
    }
}
