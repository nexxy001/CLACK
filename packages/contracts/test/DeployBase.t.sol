// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {DeployBase} from "../script/DeployBase.s.sol";
import {BurnableClack, MockToken} from "./mocks/Tokens.sol";

contract DeployBaseTest is Test {
    DeployBase script = new DeployBase();

    function _config(address owner) internal returns (DeployBase.Config memory c) {
        c.owner = owner;
        c.operator = makeAddr("operator");
        c.heartbeatSigner = makeAddr("signer");
        c.keeper = makeAddr("keeper");
        c.agentRegistry = makeAddr("agents");
        c.swapRouter = makeAddr("swap");
        c.positions = makeAddr("positions");
        c.paymentTokens = new address[](1);
        c.paymentTokens[0] = address(new MockToken(6));
    }

    function test_WiresEverythingAndHandsOverOwnership() public {
        address multisig = makeAddr("multisig");
        DeployBase.Config memory c = _config(multisig);
        c.clack = address(new BurnableClack());
        DeployBase.Deployment memory d = script.deploy(c, address(script));
        assertEq(address(d.router.adapter()), address(d.adapter));
        assertEq(d.adapter.feeRouter(), address(d.router));
        assertEq(address(d.router.clack()), c.clack);
        assertEq(d.router.burnBps(), 8000);
        assertTrue(d.router.isPaymentToken(c.paymentTokens[0]));
        assertEq(d.registry.heartbeatSigner(), c.heartbeatSigner);
        vm.startPrank(multisig);
        d.registry.acceptOwnership();
        d.router.acceptOwnership();
        d.adapter.acceptOwnership();
        assertEq(d.router.owner(), multisig);
    }

    function test_CreatesATestTokenWhenNoneIsGiven() public {
        DeployBase.Config memory c = _config(address(script));
        DeployBase.Deployment memory d = script.deploy(c, address(script));
        assertEq(BurnableClack(d.clack).balanceOf(address(script)), 1_000_000_000 ether);
        assertEq(d.router.pendingOwner(), address(0));
    }

    function test_RevertWhen_ChainIsNotBase() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(DeployBase.UnsupportedChain.selector, 1));
        script.loadConfig(address(this));
    }
}
