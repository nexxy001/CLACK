// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ISwapAdapter} from "../../src/interfaces/ISwapAdapter.sol";
import {FeeBurnRouter} from "../../src/FeeBurnRouter.sol";

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @dev A DEX with a fixed price that can be told to misbehave.
contract MockAdapter is ISwapAdapter {
    using SafeERC20 for IERC20;

    enum Mode {
        Honest,
        Lies, // Claims the minimum but pays half.
        Underspends,
        ReentersSync,
        ReentersBurn
    }

    address public immutable clack;
    uint256 public clackPerToken = 3;
    /// How much of each side enters the pool.
    uint256 public tokenUsedBps = 10_000;
    uint256 public clackUsedBps = 10_000;
    Mode public mode;

    constructor(address clack_) {
        clack = clack_;
    }

    function set(Mode mode_) external {
        mode = mode_;
    }

    function setUsed(uint256 tokenBps, uint256 clackBps) external {
        (tokenUsedBps, clackUsedBps) = (tokenBps, clackBps);
    }

    function swapForClack(address token, uint256 amountIn, uint256 minOut, uint256) external returns (uint256 out) {
        if (mode == Mode.ReentersSync) FeeBurnRouter(msg.sender).sync(token);
        if (mode == Mode.ReentersBurn) FeeBurnRouter(msg.sender).burnHeldClack();
        IERC20(token).safeTransferFrom(msg.sender, address(this), mode == Mode.Underspends ? amountIn - 1 : amountIn);
        out = amountIn * clackPerToken;
        IMintable(clack).mint(msg.sender, mode == Mode.Lies ? minOut / 2 : out);
    }

    function addPermanentLiquidity(address token, uint256 tokenAmount, uint256 clackAmount, uint256, uint256, uint256)
        external
        returns (uint256 tokenUsed, uint256 clackUsed)
    {
        tokenUsed = tokenAmount * tokenUsedBps / 10_000;
        clackUsed = clackAmount * clackUsedBps / 10_000;
        IERC20(token).safeTransferFrom(msg.sender, address(this), tokenUsed);
        IERC20(clack).safeTransferFrom(msg.sender, address(this), clackUsed);
    }
}
