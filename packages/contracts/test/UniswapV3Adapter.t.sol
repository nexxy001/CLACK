// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Test} from "forge-std/Test.sol";
import {UniswapV3Adapter as Adapter} from "../src/adapters/UniswapV3Adapter.sol";

/// @dev Rules that need no real Uniswap. The rest is in UniswapV3.fork.t.sol.
contract UniswapV3AdapterTest is Test {
    Adapter adapter;
    address router = makeAddr("router");
    address clack = makeAddr("clack");
    address usdc = makeAddr("usdc");
    address weth = makeAddr("weth");

    function setUp() public {
        adapter = new Adapter(address(this), router, clack, makeAddr("swapRouter"), address(this));
    }

    // This test contract stands in for the position manager and the factory.
    function factory() external view returns (address) {
        return address(this);
    }

    function feeAmountTickSpacing(uint24 fee) external pure returns (int24) {
        return fee == 3000 ? int24(60) : int24(0);
    }

    function test_AcceptsDirectAndMultiHopRoutes() public {
        adapter.setRoute(usdc, abi.encodePacked(usdc, uint24(3000), clack), 3000);
        bytes memory path = abi.encodePacked(usdc, uint24(500), weth, uint24(3000), clack);
        adapter.setRoute(usdc, path, 3000);
        assertEq(adapter.swapPath(usdc), path);
    }

    function test_RejectsRoutesThatDoNotEndInClack() public {
        bytes[5] memory paths = [
            bytes(""),
            abi.encodePacked(usdc),
            abi.encodePacked(usdc, uint24(3000), weth),
            abi.encodePacked(weth, uint24(3000), clack),
            abi.encodePacked(usdc, uint24(3000), clack, uint8(1))
        ];
        for (uint256 i = 0; i < paths.length; i++) {
            vm.expectRevert(Adapter.InvalidPath.selector);
            adapter.setRoute(usdc, paths[i], 3000);
        }
        vm.expectRevert(abi.encodeWithSelector(Adapter.InvalidFee.selector, 1234));
        adapter.setRoute(usdc, abi.encodePacked(usdc, uint24(3000), clack), 1234);
    }

    function test_OnlyFeeRouterTrades() public {
        vm.expectRevert(abi.encodeWithSelector(Adapter.NotFeeRouter.selector, address(this)));
        adapter.swapForClack(usdc, 1, 1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(Adapter.NotFeeRouter.selector, address(this)));
        adapter.addPermanentLiquidity(usdc, 1, 1, 1, 1, block.timestamp);
        vm.startPrank(router);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, router));
        adapter.setRoute(usdc, "", 3000);
        vm.expectRevert(abi.encodeWithSelector(Adapter.NoRoute.selector, usdc));
        adapter.swapForClack(usdc, 1, 1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(Adapter.NoRoute.selector, usdc));
        adapter.addPermanentLiquidity(usdc, 1, 1, 1, 1, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(Adapter.DeadlinePassed.selector, block.timestamp - 1));
        adapter.swapForClack(usdc, 1, 1, block.timestamp - 1);
        vm.expectRevert(abi.encodeWithSelector(Adapter.NoPosition.selector, usdc, 3000));
        adapter.collectPoolFees(usdc, 3000);
    }
}
