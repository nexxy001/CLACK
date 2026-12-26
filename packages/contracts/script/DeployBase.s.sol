// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {UniswapV3Adapter} from "../src/adapters/UniswapV3Adapter.sol";
import {DesktopBillingRegistry} from "../src/DesktopBillingRegistry.sol";
import {FeeBurnRouter} from "../src/FeeBurnRouter.sol";
import {TestClack} from "./TestClack.sol";

/// @notice Deploys the registry, the router and its Uniswap v3 adapter.
/// @dev Signs with `--account` (recommended) or else DEPLOY_PRIVATE_KEY from the
/// environment. See packages/contracts/README.md.
contract DeployBase is Script {
    struct Config {
        address owner;
        address operator;
        address heartbeatSigner;
        address keeper;
        address clack;
        address agentRegistry;
        address swapRouter;
        address positions;
        address[] paymentTokens;
    }

    struct Deployment {
        address clack;
        DesktopBillingRegistry registry;
        FeeBurnRouter router;
        UniswapV3Adapter adapter;
    }

    error UnsupportedChain(uint256 chainId);
    error MissingSetting(string name);

    function run() external returns (Deployment memory deployment) {
        uint256 key = _envKey("DEPLOY_PRIVATE_KEY");
        if (key == 0) vm.startBroadcast();
        else vm.startBroadcast(key);
        (, address deployer,) = vm.readCallers();
        deployment = deploy(loadConfig(deployer), deployer);
        vm.stopBroadcast();

        console.log("DesktopBillingRegistry", address(deployment.registry));
        console.log("FeeBurnRouter         ", address(deployment.router));
        console.log("UniswapV3Adapter      ", address(deployment.adapter));
        console.log("$CLACK                ", deployment.clack);
        console.log("Set BILLING_REGISTRY_ADDRESS, FEE_BURN_ROUTER_ADDRESS and PROTOCOL_TOKEN_ADDRESS in .env");
        if (deployment.router.pendingOwner() != address(0)) {
            console.log("Now call acceptOwnership() on all three from", deployment.router.pendingOwner());
        }
    }

    function deploy(Config memory config, address deployer) public returns (Deployment memory d) {
        d.clack = config.clack == address(0) ? address(new TestClack(config.owner)) : config.clack;
        d.registry = new DesktopBillingRegistry(
            deployer, config.agentRegistry, config.operator, config.heartbeatSigner
        );
        d.router = new FeeBurnRouter(deployer, d.clack, config.keeper, config.paymentTokens);
        d.adapter = new UniswapV3Adapter(deployer, address(d.router), d.clack, config.swapRouter, config.positions);
        d.router.setAdapter(address(d.adapter));
        if (config.owner != deployer) {
            d.registry.transferOwnership(config.owner);
            d.router.transferOwnership(config.owner);
            d.adapter.transferOwnership(config.owner);
        }
    }

    function loadConfig(address deployer) public view returns (Config memory c) {
        bool mainnet = block.chainid == 8453;
        if (!mainnet && block.chainid != 84_532) revert UnsupportedChain(block.chainid);

        c.owner = _envAddress("CONTRACT_OWNER_ADDRESS", mainnet ? address(0) : deployer);
        c.operator = _envAddress("REGISTRY_OPERATOR_ADDRESS", mainnet ? address(0) : deployer);
        c.keeper = _envAddress("BUYBACK_KEEPER_ADDRESS", mainnet ? address(0) : deployer);
        c.heartbeatSigner = _envAddress("HEARTBEAT_SIGNER_ADDRESS", address(0));
        c.clack = _envAddress("PROTOCOL_TOKEN_ADDRESS", address(0));
        if (c.owner == address(0)) revert MissingSetting("CONTRACT_OWNER_ADDRESS");
        if (c.operator == address(0)) revert MissingSetting("REGISTRY_OPERATOR_ADDRESS");
        if (c.keeper == address(0)) revert MissingSetting("BUYBACK_KEEPER_ADDRESS");
        if (c.heartbeatSigner == address(0)) revert MissingSetting("HEARTBEAT_SIGNER_ADDRESS");
        // Only a testnet may fall back to the worthless stand-in.
        if (mainnet && c.clack == address(0)) revert MissingSetting("PROTOCOL_TOKEN_ADDRESS");

        c.agentRegistry = _envAddress(
            "ERC8004_REGISTRY_ADDRESS",
            mainnet ? 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432 : 0x8004A818BFB912233c491871b3d84c89A494BD9e
        );
        c.swapRouter =
            mainnet ? 0x2626664c2603336E57B271c5C0b26F421741e481 : 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4;
        c.positions =
            mainnet ? 0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1 : 0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2;

        address usdc = mainnet
            ? _envAddress("USDC_ADDRESS", 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913)
            : _envAddress("USDC_SEPOLIA_ADDRESS", 0x036CbD53842c5426634e7929541eC2318f3dCF7e);
        address nvdac = _envAddress("NVDAC_ADDRESS", address(0));
        address antc = _envAddress("ANTC_ADDRESS", address(0));
        c.paymentTokens = new address[](1 + (nvdac == address(0) ? 0 : 1) + (antc == address(0) ? 0 : 1));
        uint256 i;
        c.paymentTokens[i++] = usdc;
        if (nvdac != address(0)) c.paymentTokens[i++] = nvdac;
        if (antc != address(0)) c.paymentTokens[i++] = antc;
    }

    /// @dev .env.example leaves unused settings empty, which means "not set".
    function _envAddress(string memory name, address fallback_) private view returns (address) {
        string memory value = vm.envOr(name, string(""));
        return bytes(value).length == 0 ? fallback_ : vm.parseAddress(value);
    }

    function _envKey(string memory name) private view returns (uint256) {
        string memory value = vm.envOr(name, string(""));
        return bytes(value).length == 0 ? 0 : vm.parseUint(value);
    }
}
