// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/// @title DesktopBillingRegistry
/// @notice Public record of CLACK desktops: who owns them, what was paid for
/// them over x402, and signed proof that they were alive.
/// @dev Holds no funds. A desktop's id here is keccak256 of its API id.
contract DesktopBillingRegistry is Ownable2Step {
    enum ReceiptKind {
        Rental,
        Renewal
    }

    struct DesktopBinding {
        address owner;
        uint64 boundAt;
        /// Agent ids start at 0, so a separate flag says whether there is one.
        bool hasAgent;
        uint256 erc8004AgentId;
    }

    struct Heartbeat {
        bytes32 desktopId;
        /// When the desktop was probed. 0 means no heartbeat was recorded.
        uint64 timestamp;
        uint64 recordedAt;
        bool alive;
    }

    struct Billing {
        uint64 receipts;
        uint64 hoursPaid;
    }

    /// @dev The API signs with this domain, which has no verifyingContract. A
    /// heartbeat states a fact about a desktop, not an instruction to a contract.
    bytes32 private constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,uint256 chainId)");
    bytes32 private constant NAME_HASH = keccak256("CLACK Heartbeat");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 public constant HEARTBEAT_TYPEHASH =
        keccak256("Heartbeat(uint256 erc8004AgentId,bytes32 desktopId,uint64 timestamp,bool alive)");

    /// @notice How far ahead of the chain the API's clock may run.
    uint256 public constant MAX_CLOCK_SKEW = 2 minutes;

    /// @notice The ERC-8004 identity registry, an ERC-721 whose ids are agents.
    IERC721 public immutable agentRegistry;

    /// @notice Address that records bindings and receipts for the API.
    address public operator;
    /// @notice Key the API signs heartbeats with.
    address public heartbeatSigner;

    Billing public totals;
    mapping(bytes32 desktopId => Billing) public billingOf;
    /// @notice Whether a payment transaction already has a receipt.
    mapping(bytes32 paymentTx => bool) public isRecorded;

    mapping(bytes32 desktopId => DesktopBinding) private _bindings;
    mapping(uint256 erc8004AgentId => Heartbeat) private _heartbeats;

    event DesktopBound(
        bytes32 indexed desktopId, address indexed owner, uint256 indexed erc8004AgentId, bool hasAgent
    );
    event ReceiptRecorded(
        bytes32 indexed desktopId,
        address indexed payer,
        bytes32 indexed paymentTx,
        ReceiptKind kind,
        address token,
        uint256 amount,
        uint32 hoursPaid
    );
    event HeartbeatRecorded(
        uint256 indexed erc8004AgentId, bytes32 indexed desktopId, uint64 timestamp, bool alive
    );
    event OperatorUpdated(address indexed operator);
    event HeartbeatSignerUpdated(address indexed signer);

    error ZeroAddress();
    error ZeroValue();
    error NotOperator(address caller);
    error DesktopAlreadyBound(bytes32 desktopId);
    error DesktopNotBound(bytes32 desktopId);
    error AgentNotOwned(uint256 erc8004AgentId, address wallet);
    error UnexpectedAgentId();
    error AgentMismatch(bytes32 desktopId, uint256 erc8004AgentId);
    error PaymentAlreadyRecorded(bytes32 paymentTx);
    error InvalidHeartbeatSignature();
    error HeartbeatNotNewer(uint64 latest, uint64 given);
    error HeartbeatInFuture(uint64 timestamp);

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator(msg.sender);
        _;
    }

    constructor(address owner_, address agentRegistry_, address operator_, address heartbeatSigner_) Ownable(owner_) {
        if (agentRegistry_ == address(0)) revert ZeroAddress();
        agentRegistry = IERC721(agentRegistry_);
        _setOperator(operator_);
        _setHeartbeatSigner(heartbeatSigner_);
    }

    /// @notice Records who owns a desktop and, optionally, the agent it belongs to.
    /// Permanent. The wallet must hold the agent at this moment.
    function bindDesktop(bytes32 desktopId, address wallet, bool hasAgent, uint256 erc8004AgentId)
        external
        onlyOperator
    {
        if (desktopId == bytes32(0)) revert ZeroValue();
        if (wallet == address(0)) revert ZeroAddress();
        if (_bindings[desktopId].owner != address(0)) revert DesktopAlreadyBound(desktopId);
        if (hasAgent) {
            if (_agentOwner(erc8004AgentId) != wallet) revert AgentNotOwned(erc8004AgentId, wallet);
        } else if (erc8004AgentId != 0) {
            revert UnexpectedAgentId();
        }
        _bindings[desktopId] = DesktopBinding(wallet, uint64(block.timestamp), hasAgent, erc8004AgentId);
        emit DesktopBound(desktopId, wallet, erc8004AgentId, hasAgent);
    }

    /// @notice Records a settled x402 payment. `paymentTx` is its transaction hash.
    function recordReceipt(
        bytes32 desktopId,
        ReceiptKind kind,
        address payer,
        address token,
        uint256 amount,
        uint32 hoursPaid,
        bytes32 paymentTx
    ) external onlyOperator {
        if (_bindings[desktopId].owner == address(0)) revert DesktopNotBound(desktopId);
        if (payer == address(0) || token == address(0)) revert ZeroAddress();
        if (amount == 0 || hoursPaid == 0 || paymentTx == bytes32(0)) revert ZeroValue();
        if (isRecorded[paymentTx]) revert PaymentAlreadyRecorded(paymentTx);
        isRecorded[paymentTx] = true;
        _bill(billingOf[desktopId], hoursPaid);
        _bill(totals, hoursPaid);
        emit ReceiptRecorded(desktopId, payer, paymentTx, kind, token, amount, hoursPaid);
    }

    /// @notice Stores a heartbeat receipt from the API. Anyone may submit one,
    /// because the signature proves it.
    function recordHeartbeat(
        uint256 erc8004AgentId,
        bytes32 desktopId,
        uint64 timestamp,
        bool alive,
        bytes calldata signature
    ) external {
        DesktopBinding storage binding = _bindings[desktopId];
        if (binding.owner == address(0)) revert DesktopNotBound(desktopId);
        if (!binding.hasAgent || binding.erc8004AgentId != erc8004AgentId) {
            revert AgentMismatch(desktopId, erc8004AgentId);
        }
        if (timestamp > block.timestamp + MAX_CLOCK_SKEW) revert HeartbeatInFuture(timestamp);
        uint64 latest = _heartbeats[erc8004AgentId].timestamp;
        if (timestamp <= latest) revert HeartbeatNotNewer(latest, timestamp);

        bytes32 digest = hashHeartbeat(erc8004AgentId, desktopId, timestamp, alive);
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        if (err != ECDSA.RecoverError.NoError || signer != heartbeatSigner) revert InvalidHeartbeatSignature();

        _heartbeats[erc8004AgentId] = Heartbeat(desktopId, timestamp, uint64(block.timestamp), alive);
        emit HeartbeatRecorded(erc8004AgentId, desktopId, timestamp, alive);
    }

    /// @notice The binding of a desktop. `owner` is zero if there is none.
    function getDesktopBinding(bytes32 desktopId) external view returns (DesktopBinding memory) {
        return _bindings[desktopId];
    }

    /// @notice The newest heartbeat of an agent. `timestamp` is zero if there is none.
    function getLatestHeartbeat(uint256 erc8004AgentId) external view returns (Heartbeat memory) {
        return _heartbeats[erc8004AgentId];
    }

    /// @notice The EIP-712 digest that the heartbeat signer signs.
    function hashHeartbeat(uint256 erc8004AgentId, bytes32 desktopId, uint64 timestamp, bool alive)
        public
        view
        returns (bytes32)
    {
        bytes32 domain = keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid));
        bytes32 message = keccak256(abi.encode(HEARTBEAT_TYPEHASH, erc8004AgentId, desktopId, timestamp, alive));
        return MessageHashUtils.toTypedDataHash(domain, message);
    }

    function setOperator(address operator_) external onlyOwner {
        _setOperator(operator_);
    }

    function setHeartbeatSigner(address signer) external onlyOwner {
        _setHeartbeatSigner(signer);
    }

    function _setOperator(address operator_) private {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorUpdated(operator_);
    }

    function _setHeartbeatSigner(address signer) private {
        if (signer == address(0)) revert ZeroAddress();
        heartbeatSigner = signer;
        emit HeartbeatSignerUpdated(signer);
    }

    function _bill(Billing storage billing, uint32 hoursPaid) private {
        billing.receipts += 1;
        billing.hoursPaid += hoursPaid;
    }

    /// @dev Zero if the agent does not exist, for which ERC-721 reverts.
    function _agentOwner(uint256 erc8004AgentId) private view returns (address) {
        try agentRegistry.ownerOf(erc8004AgentId) returns (address holder) {
            return holder;
        } catch {
            return address(0);
        }
    }
}
