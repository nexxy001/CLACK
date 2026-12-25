// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {Test} from "forge-std/Test.sol";
import {DeployBase} from "../script/DeployBase.s.sol";
import {TestClack} from "../script/TestClack.sol";
import {UniswapV3Adapter} from "../src/adapters/UniswapV3Adapter.sol";
import {FeeBurnRouter} from "../src/FeeBurnRouter.sol";
import {INonfungiblePositionManager} from "../src/interfaces/IUniswapV3.sol";

interface IPoolCreator {
    function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96)
        external
        payable
        returns (address);
}

interface IPositions {
    function positions(uint256 id)
        external
        view
        returns (uint96, address, address, address, uint24, int24, int24, uint128, uint256, uint256, uint128, uint128);
}

/// @dev Runs the deployed system against the real Uniswap v3 contracts on a
/// fork of Base or Base Sepolia. Skipped unless FORK_RPC_URL is set.
abstract contract UniswapV3ForkBase is Test {
    uint24 constant FEE = 3000;
    FeeBurnRouter router;
    UniswapV3Adapter adapter;
    TestClack clack;
    IERC20 usdc;
    DeployBase.Config config;

    /// @dev Uniswap orders a pool's tokens by address, so both orders are run.
    function _clackFirst() internal pure virtual returns (bool);

    function setUp() public {
        string memory url = vm.envOr("FORK_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url);
        DeployBase script = new DeployBase();
        vm.setEnv("HEARTBEAT_SIGNER_ADDRESS", vm.toString(makeAddr("signer")));
        vm.setEnv("CONTRACT_OWNER_ADDRESS", vm.toString(address(script)));
        vm.setEnv("REGISTRY_OPERATOR_ADDRESS", vm.toString(makeAddr("operator")));
        vm.setEnv("BUYBACK_KEEPER_ADDRESS", vm.toString(address(this)));
        vm.setEnv("PROTOCOL_TOKEN_ADDRESS", vm.toString(makeAddr("clack")));
        config = script.loadConfig(address(script));
        usdc = IERC20(config.paymentTokens[0]);
        clack = _deployClack();
        config.clack = address(clack);
        // The script contract makes the calls here, so it plays the deployer.
        DeployBase.Deployment memory d = script.deploy(config, address(script));
        (router, adapter) = (d.router, d.adapter);

        // A pool at 1 USDC = 100 $CLACK with 10,000 USDC on one side.
        deal(address(usdc), address(this), 20_000e6);
        bool usdcFirst = address(usdc) < address(clack);
        // sqrt(1e20 / 1e6) = 1e7 and its inverse, as Q96 numbers.
        uint160 price = usdcFirst ? uint160(1e7 * 2 ** 96) : uint160(uint256(2 ** 96) / 1e7);
        (address token0, address token1) =
            usdcFirst ? (address(usdc), address(clack)) : (address(clack), address(usdc));
        IPoolCreator(config.positions).createAndInitializePoolIfNecessary(token0, token1, FEE, price);
        usdc.approve(config.positions, type(uint256).max);
        clack.approve(config.positions, type(uint256).max);
        INonfungiblePositionManager(config.positions).mint(
            INonfungiblePositionManager.MintParams({
                token0: token0,
                token1: token1,
                fee: FEE,
                tickLower: -887_220,
                tickUpper: 887_220,
                amount0Desired: usdcFirst ? 10_000e6 : 1_000_000e18,
                amount1Desired: usdcFirst ? 1_000_000e18 : 10_000e6,
                amount0Min: 0,
                amount1Min: 0,
                recipient: address(this),
                deadline: block.timestamp
            })
        );
        vm.prank(address(script));
        adapter.setRoute(address(usdc), abi.encodePacked(address(usdc), FEE, address(clack)), FEE);
    }

    function test_ForkBuybackBurnAndPermanentLiquidity() public {
        usdc.transfer(address(router), 100e6); // As x402 pays.
        uint256 supply = clack.totalSupply();
        uint256 burned = router.executeBuybackAndBurn(address(usdc), 80e6, 7_800e18, block.timestamp);
        assertApproxEqRel(burned, 7_912e18, 0.002e18); // 8,000 less the 0.3% fee and price impact.
        assertEq(clack.totalSupply(), supply - burned);

        // Twice: first a new position, then more liquidity in the same one.
        router.allocateLp(address(usdc), 10e6, 450e18, 4.9e6, 450e18, block.timestamp);
        uint256 id = adapter.positionOf(address(usdc), FEE);
        uint128 liquidity = _liquidity(id);
        assertGt(liquidity, 0);
        assertEq(IERC721(config.positions).ownerOf(id), address(adapter));
        router.allocateLp(address(usdc), 10e6, 450e18, 4.9e6, 450e18, block.timestamp);
        assertEq(adapter.positionOf(address(usdc), FEE), id);
        assertGt(_liquidity(id), liquidity);

        assertEq(router.trackedReserves(address(usdc)), usdc.balanceOf(address(router)));
        assertEq(router.burnReserve(address(usdc)), 0);
        assertEq(router.totalLpAllocated(address(usdc)) + router.lpReserve(address(usdc)), 20e6);
        assertEq(usdc.balanceOf(address(adapter)), 0);
        assertEq(clack.balanceOf(address(adapter)), 0);
        assertEq(clack.balanceOf(address(router)), 0);

        // Trading fees of the locked position become revenue again.
        usdc.transfer(address(router), 1000e6);
        router.executeBuybackAndBurn(address(usdc), 800e6, 1, block.timestamp);
        uint256 revenue = router.cumulativeRevenue(address(usdc));
        (uint256 fees,) = adapter.collectPoolFees(address(usdc), FEE);
        assertGt(fees, 0);
        router.sync(address(usdc));
        assertEq(router.cumulativeRevenue(address(usdc)), revenue + fees);
    }

    function test_ForkUniswapEnforcesTheMinimum() public {
        usdc.transfer(address(router), 100e6);
        vm.expectRevert(bytes("Too little received"));
        router.executeBuybackAndBurn(address(usdc), 80e6, 8_000e18, block.timestamp);
        vm.expectRevert(bytes("Price slippage check"));
        router.allocateLp(address(usdc), 10e6, 1, 5e6, 5_000e18, block.timestamp);
        assertEq(router.totalBurned(), 0);
    }

    function _deployClack() private returns (TestClack) {
        bytes32 code = keccak256(abi.encodePacked(type(TestClack).creationCode, abi.encode(address(this))));
        uint256 salt;
        while ((vm.computeCreate2Address(bytes32(salt), code, address(this)) < address(usdc)) != _clackFirst()) {
            salt++;
        }
        return new TestClack{salt: bytes32(salt)}(address(this));
    }

    function _liquidity(uint256 id) private view returns (uint128 liquidity) {
        (,,,,,,, liquidity,,,,) = IPositions(config.positions).positions(id);
    }
}

contract UniswapV3ForkClackFirstTest is UniswapV3ForkBase {
    function _clackFirst() internal pure override returns (bool) {
        return true;
    }
}

contract UniswapV3ForkUsdcFirstTest is UniswapV3ForkBase {
    function _clackFirst() internal pure override returns (bool) {
        return false;
    }
}
