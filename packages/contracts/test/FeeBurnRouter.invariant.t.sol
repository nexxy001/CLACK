// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {FeeBurnRouter} from "../src/FeeBurnRouter.sol";
import {MockAdapter} from "./mocks/MockAdapter.sol";
import {BurnableClack, MockToken} from "./mocks/Tokens.sol";

/// @dev Uses the router the way payers, the keeper and the owner would.
contract RouterHandler is Test {
    FeeBurnRouter immutable router;
    MockAdapter immutable adapter;
    MockToken immutable token;
    address immutable owner;
    uint256 public paid;
    uint256 public spentOnBuybacks;

    constructor(FeeBurnRouter router_, MockAdapter adapter_, MockToken token_, address owner_) {
        (router, adapter, token, owner) = (router_, adapter_, token_, owner_);
    }

    function payDirectly(uint96 amount) external {
        token.mint(address(router), amount);
        paid += amount;
    }

    function accrue(uint96 amount) external {
        if (amount == 0) return;
        token.mint(address(this), amount);
        token.approve(address(router), amount);
        router.accrueAndSplit(address(token), amount);
        paid += amount;
    }

    function sync() external {
        router.sync(address(token));
    }

    function buyback(uint256 amount) external {
        uint256 reserve = router.burnReserve(address(token));
        if (reserve == 0) return;
        amount = bound(amount, 1, reserve);
        vm.prank(owner);
        router.executeBuybackAndBurn(address(token), amount, 1, block.timestamp);
        spentOnBuybacks += amount;
    }

    function allocate(uint256 amount, uint16 tokenBps, uint16 clackBps) external {
        uint256 reserve = router.lpReserve(address(token));
        if (reserve < 4) return; // Less can round to nothing, which reverts.
        amount = bound(amount, 4, reserve);
        adapter.setUsed(bound(tokenBps, 5000, 10_000), bound(clackBps, 5000, 10_000));
        vm.prank(owner);
        router.allocateLp(address(token), amount, 1, 1, 1, block.timestamp);
    }

    function setSplit(uint16 bps) external {
        vm.prank(owner);
        router.setBurnBps(uint16(bound(bps, 5000, 9000)));
    }
}

contract FeeBurnRouterInvariantTest is Test {
    FeeBurnRouter router;
    RouterHandler handler;
    MockToken token;
    BurnableClack clack;

    function setUp() public {
        address owner = makeAddr("owner");
        clack = new BurnableClack();
        token = new MockToken(6);
        address[] memory tokens = new address[](1);
        tokens[0] = address(token);
        router = new FeeBurnRouter(owner, address(clack), owner, tokens);
        MockAdapter adapter = new MockAdapter(address(clack));
        vm.prank(owner);
        router.setAdapter(address(adapter));
        handler = new RouterHandler(router, adapter, token, owner);
        targetContract(address(handler));
    }

    /// @dev Every unit ever paid is in a reserve, spent as intended or pending.
    function invariant_EveryUnitIsAccountedFor() public view {
        address t = address(token);
        uint256 pending = router.pendingRevenue(t);
        assertEq(router.trackedReserves(t) + pending, token.balanceOf(address(router)));
        assertEq(router.cumulativeRevenue(t) + pending, handler.paid());
        assertEq(
            router.trackedReserves(t) + handler.spentOnBuybacks() + router.totalLpAllocated(t),
            router.cumulativeRevenue(t)
        );
    }

    /// @dev $CLACK is either burned or in the pool. The router keeps none.
    function invariant_NoClackIsKept() public view {
        assertEq(clack.balanceOf(address(router)), 0);
        assertEq(clack.totalSupply(), router.totalClackInLp());
    }
}
