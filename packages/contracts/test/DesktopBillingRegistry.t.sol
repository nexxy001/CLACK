// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Test} from "forge-std/Test.sol";
import {DesktopBillingRegistry as Registry} from "../src/DesktopBillingRegistry.sol";
import {MockAgentRegistry} from "./mocks/Tokens.sol";

contract DesktopBillingRegistryTest is Test {
    Registry registry;
    MockAgentRegistry agents;
    address owner = makeAddr("owner");
    address operator = makeAddr("operator");
    address wallet = makeAddr("wallet");
    address stranger = makeAddr("stranger");
    address usdc = makeAddr("usdc");
    address signer;
    uint256 signerKey;

    bytes32 constant DESKTOP = keccak256("desktop-1");
    bytes32 constant TX = keccak256("payment-1");
    uint256 constant AGENT = 42;

    function setUp() public {
        vm.chainId(84_532);
        vm.warp(1_800_000_000);
        (signer, signerKey) = makeAddrAndKey("heartbeat signer");
        agents = new MockAgentRegistry();
        agents.mint(wallet, AGENT);
        agents.mint(wallet, 0);
        registry = new Registry(owner, address(agents), operator, signer);
    }

    function _bind() internal {
        vm.prank(operator);
        registry.bindDesktop(DESKTOP, wallet, true, AGENT);
    }

    function _sign(uint256 key, uint256 agent, bytes32 desktop, uint64 time, bool alive)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, registry.hashHeartbeat(agent, desktop, time, alive));
        return abi.encodePacked(r, s, v);
    }

    // --- Binding -----------------------------------------------------------------

    function test_BindsDesktopToWalletAndAgent() public {
        vm.expectEmit(address(registry));
        emit Registry.DesktopBound(DESKTOP, wallet, AGENT, true);
        _bind();
        Registry.DesktopBinding memory b = registry.getDesktopBinding(DESKTOP);
        assertEq(b.owner, wallet);
        assertTrue(b.hasAgent);
        assertEq(b.erc8004AgentId, AGENT);
        assertEq(b.boundAt, block.timestamp);
    }

    function test_TellsAgentZeroFromNoAgent() public {
        vm.startPrank(operator);
        registry.bindDesktop("a", wallet, true, 0);
        registry.bindDesktop("b", wallet, false, 0);
        assertTrue(registry.getDesktopBinding("a").hasAgent);
        assertFalse(registry.getDesktopBinding("b").hasAgent);
        vm.expectRevert(Registry.UnexpectedAgentId.selector);
        registry.bindDesktop("c", wallet, false, AGENT);
    }

    function test_RevertWhen_WalletDoesNotOwnAgent() public {
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(Registry.AgentNotOwned.selector, AGENT, stranger));
        registry.bindDesktop(DESKTOP, stranger, true, AGENT);
        vm.expectRevert(abi.encodeWithSelector(Registry.AgentNotOwned.selector, 999, wallet));
        registry.bindDesktop(DESKTOP, wallet, true, 999); // Not registered.
    }

    function test_BindingIsPermanent() public {
        _bind();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Registry.DesktopAlreadyBound.selector, DESKTOP));
        registry.bindDesktop(DESKTOP, stranger, false, 0);
    }

    function test_RevertWhen_BindingEmptyValues() public {
        vm.startPrank(operator);
        vm.expectRevert(Registry.ZeroValue.selector);
        registry.bindDesktop(0, wallet, false, 0);
        vm.expectRevert(Registry.ZeroAddress.selector);
        registry.bindDesktop(DESKTOP, address(0), false, 0);
    }

    function test_UnknownDesktopIsEmpty() public view {
        assertEq(registry.getDesktopBinding(DESKTOP).owner, address(0));
        assertEq(registry.getLatestHeartbeat(AGENT).timestamp, 0);
    }

    function testFuzz_Binding(bytes32 desktop, address holder, uint256 agent) public {
        vm.assume(desktop != 0 && holder != address(0) && agent != AGENT && agent != 0);
        agents.mint(holder, agent);
        vm.prank(operator);
        registry.bindDesktop(desktop, holder, true, agent);
        assertEq(registry.getDesktopBinding(desktop).owner, holder);
        assertEq(registry.getDesktopBinding(desktop).erc8004AgentId, agent);
    }

    // --- Receipts ----------------------------------------------------------------

    function test_RecordsRentalAndRenewal() public {
        _bind();
        vm.startPrank(operator);
        vm.expectEmit(address(registry));
        emit Registry.ReceiptRecorded(DESKTOP, wallet, TX, Registry.ReceiptKind.Rental, usdc, 100_000, 1);
        registry.recordReceipt(DESKTOP, Registry.ReceiptKind.Rental, wallet, usdc, 100_000, 1, TX);
        registry.recordReceipt(DESKTOP, Registry.ReceiptKind.Renewal, stranger, usdc, 300_000, 3, "tx2");
        (uint64 receipts, uint64 hoursPaid) = registry.billingOf(DESKTOP);
        assertEq(receipts, 2);
        assertEq(hoursPaid, 4);
        (receipts, hoursPaid) = registry.totals();
        assertEq(receipts, 2);
        assertEq(hoursPaid, 4);
    }

    function test_RecordsEachPaymentOnce() public {
        _bind();
        vm.startPrank(operator);
        registry.bindDesktop("other", wallet, false, 0);
        registry.recordReceipt(DESKTOP, Registry.ReceiptKind.Rental, wallet, usdc, 1, 1, TX);
        vm.expectRevert(abi.encodeWithSelector(Registry.PaymentAlreadyRecorded.selector, TX));
        registry.recordReceipt("other", Registry.ReceiptKind.Rental, wallet, usdc, 1, 1, TX);
    }

    function test_RevertWhen_ReceiptIsIncomplete() public {
        Registry.ReceiptKind kind = Registry.ReceiptKind.Rental;
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Registry.DesktopNotBound.selector, DESKTOP));
        registry.recordReceipt(DESKTOP, kind, wallet, usdc, 1, 1, TX);
        _bind();
        vm.startPrank(operator);
        vm.expectRevert(Registry.ZeroAddress.selector);
        registry.recordReceipt(DESKTOP, kind, address(0), usdc, 1, 1, TX);
        vm.expectRevert(Registry.ZeroAddress.selector);
        registry.recordReceipt(DESKTOP, kind, wallet, address(0), 1, 1, TX);
        vm.expectRevert(Registry.ZeroValue.selector);
        registry.recordReceipt(DESKTOP, kind, wallet, usdc, 0, 1, TX);
        vm.expectRevert(Registry.ZeroValue.selector);
        registry.recordReceipt(DESKTOP, kind, wallet, usdc, 1, 0, TX);
        vm.expectRevert(Registry.ZeroValue.selector);
        registry.recordReceipt(DESKTOP, kind, wallet, usdc, 1, 1, 0);
    }

    // --- Heartbeats ----------------------------------------------------------------

    /// @dev Signed by apps/api's own code, so this fails if the two formats drift.
    function test_AcceptsHeartbeatSignedByTheApi() public {
        bytes32 desktop = keccak256("7203ce8a-e7e1-4e07-b7fb-90110feb82ce");
        vm.prank(operator);
        registry.bindDesktop(desktop, wallet, true, AGENT);
        vm.prank(owner);
        registry.setHeartbeatSigner(0x73facf200488f48DC2BeFe3c1d8703c01E916426);
        registry.recordHeartbeat(
            AGENT,
            desktop,
            1_798_225_722,
            true,
            hex"f2efde2d5777b4e4e235f6871f8824c97c41cac592323753275bd38866501a1e0be898b07fcea6dc85f6d1a121c3de49c66af4430b77b722ab4da5622b0166a01b"
        );
        assertEq(registry.getLatestHeartbeat(AGENT).timestamp, 1_798_225_722);
    }

    function test_AnyoneCanCheckpointASignedHeartbeat() public {
        _bind();
        uint64 time = uint64(block.timestamp) - 5;
        bytes memory signature = _sign(signerKey, AGENT, DESKTOP, time, true);
        vm.expectEmit(address(registry));
        emit Registry.HeartbeatRecorded(AGENT, DESKTOP, time, true);
        vm.prank(stranger);
        registry.recordHeartbeat(AGENT, DESKTOP, time, true, signature);
        Registry.Heartbeat memory h = registry.getLatestHeartbeat(AGENT);
        assertEq(h.desktopId, DESKTOP);
        assertEq(h.timestamp, time);
        assertEq(h.recordedAt, block.timestamp);
        assertTrue(h.alive);

        registry.recordHeartbeat(AGENT, DESKTOP, time + 1, false, _sign(signerKey, AGENT, DESKTOP, time + 1, false));
        assertFalse(registry.getLatestHeartbeat(AGENT).alive);
    }

    function test_RevertWhen_HeartbeatIsReplayedOrOlder() public {
        _bind();
        uint64 time = uint64(block.timestamp);
        bytes memory signature = _sign(signerKey, AGENT, DESKTOP, time, true);
        registry.recordHeartbeat(AGENT, DESKTOP, time, true, signature);
        vm.expectRevert(abi.encodeWithSelector(Registry.HeartbeatNotNewer.selector, time, time));
        registry.recordHeartbeat(AGENT, DESKTOP, time, true, signature);
        signature = _sign(signerKey, AGENT, DESKTOP, time - 1, true);
        vm.expectRevert(abi.encodeWithSelector(Registry.HeartbeatNotNewer.selector, time, time - 1));
        registry.recordHeartbeat(AGENT, DESKTOP, time - 1, true, signature);
    }

    function test_AllowsSmallClockSkewOnly() public {
        _bind();
        uint64 time = uint64(block.timestamp) + 2 minutes;
        bytes memory signature = _sign(signerKey, AGENT, DESKTOP, time + 1, true);
        vm.expectRevert(abi.encodeWithSelector(Registry.HeartbeatInFuture.selector, time + 1));
        registry.recordHeartbeat(AGENT, DESKTOP, time + 1, true, signature);
        registry.recordHeartbeat(AGENT, DESKTOP, time, true, _sign(signerKey, AGENT, DESKTOP, time, true));
    }

    function test_RevertWhen_HeartbeatIsForAnotherAgent() public {
        _bind();
        vm.prank(operator);
        registry.bindDesktop("plain", wallet, false, 0);
        uint64 time = uint64(block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(Registry.AgentMismatch.selector, DESKTOP, 0));
        registry.recordHeartbeat(0, DESKTOP, time, true, "");
        // A desktop without an agent must not speak for agent 0.
        vm.expectRevert(abi.encodeWithSelector(Registry.AgentMismatch.selector, bytes32("plain"), 0));
        registry.recordHeartbeat(0, "plain", time, true, "");
        vm.expectRevert(abi.encodeWithSelector(Registry.DesktopNotBound.selector, bytes32("none")));
        registry.recordHeartbeat(AGENT, "none", time, true, "");
    }

    function test_RevertWhen_SignatureIsFromAnotherChain() public {
        _bind();
        uint64 time = uint64(block.timestamp);
        bytes memory signature = _sign(signerKey, AGENT, DESKTOP, time, true);
        vm.chainId(8453);
        vm.expectRevert(Registry.InvalidHeartbeatSignature.selector);
        registry.recordHeartbeat(AGENT, DESKTOP, time, true, signature);
    }

    function test_OldSignerStopsWorkingAfterRotation() public {
        _bind();
        uint64 time = uint64(block.timestamp);
        bytes memory signature = _sign(signerKey, AGENT, DESKTOP, time, true);
        vm.prank(owner);
        registry.setHeartbeatSigner(stranger);
        vm.expectRevert(Registry.InvalidHeartbeatSignature.selector);
        registry.recordHeartbeat(AGENT, DESKTOP, time, true, signature);
    }

    function testFuzz_RejectsOtherSigners(uint256 key) public {
        key = bound(key, 1, 1e60);
        vm.assume(key != signerKey);
        _bind();
        uint64 time = uint64(block.timestamp);
        bytes memory signature = _sign(key, AGENT, DESKTOP, time, true);
        vm.expectRevert(Registry.InvalidHeartbeatSignature.selector);
        registry.recordHeartbeat(AGENT, DESKTOP, time, true, signature);
    }

    function testFuzz_RejectsMalformedSignatures(bytes calldata signature) public {
        _bind();
        vm.expectRevert(Registry.InvalidHeartbeatSignature.selector);
        registry.recordHeartbeat(AGENT, DESKTOP, uint64(block.timestamp), true, signature);
    }

    function testFuzz_RejectsChangedContent(uint64 signedTime, uint64 sentTime, bool alive) public {
        signedTime = uint64(bound(signedTime, 1, block.timestamp));
        sentTime = uint64(bound(sentTime, 1, block.timestamp));
        _bind();
        bytes memory signature = _sign(signerKey, AGENT, DESKTOP, signedTime, alive);
        if (sentTime != signedTime) {
            vm.expectRevert(Registry.InvalidHeartbeatSignature.selector);
            registry.recordHeartbeat(AGENT, DESKTOP, sentTime, alive, signature);
        }
        vm.expectRevert(Registry.InvalidHeartbeatSignature.selector);
        registry.recordHeartbeat(AGENT, DESKTOP, signedTime, !alive, signature);
        registry.recordHeartbeat(AGENT, DESKTOP, signedTime, alive, signature);
    }

    // --- Access ----------------------------------------------------------------------

    function testFuzz_OnlyOperatorRecords(address caller) public {
        vm.assume(caller != operator);
        vm.startPrank(caller);
        vm.expectRevert(abi.encodeWithSelector(Registry.NotOperator.selector, caller));
        registry.bindDesktop(DESKTOP, wallet, false, 0);
        vm.expectRevert(abi.encodeWithSelector(Registry.NotOperator.selector, caller));
        registry.recordReceipt(DESKTOP, Registry.ReceiptKind.Rental, wallet, usdc, 1, 1, TX);
    }

    function test_OnlyOwnerChangesRoles() public {
        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        registry.setOperator(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        registry.setHeartbeatSigner(stranger);
        vm.stopPrank();
        vm.startPrank(owner);
        vm.expectRevert(Registry.ZeroAddress.selector);
        registry.setOperator(address(0));
        vm.expectRevert(Registry.ZeroAddress.selector);
        registry.setHeartbeatSigner(address(0));
        registry.setOperator(stranger);
        assertEq(registry.operator(), stranger);
    }

    function test_OwnershipMovesInTwoSteps() public {
        vm.prank(owner);
        registry.transferOwnership(stranger);
        assertEq(registry.owner(), owner);
        vm.prank(stranger);
        registry.acceptOwnership();
        assertEq(registry.owner(), stranger);
    }
}
