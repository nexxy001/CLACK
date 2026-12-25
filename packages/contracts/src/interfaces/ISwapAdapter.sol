// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Connects FeeBurnRouter to a DEX. Both functions pull their input
/// from the caller, who has approved it, and pay the output back to the caller.
/// @dev The router measures its own balances and does not trust returned values.
interface ISwapAdapter {
    /// @notice Sells exactly `amountIn` of `tokenIn` for at least `minAmountOut` of $CLACK.
    function swapForClack(address tokenIn, uint256 amountIn, uint256 minAmountOut, uint256 deadline)
        external
        returns (uint256 amountOut);

    /// @notice Adds `token` and $CLACK as liquidity that can never be withdrawn.
    /// Whatever the pool's price leaves unused is returned to the caller.
    function addPermanentLiquidity(
        address token,
        uint256 tokenAmount,
        uint256 clackAmount,
        uint256 minToken,
        uint256 minClack,
        uint256 deadline
    ) external returns (uint256 tokenUsed, uint256 clackUsed);
}
