// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @dev A stand-in for $CLACK on Base Sepolia only. It has no value.
contract TestClack is ERC20Burnable {
    constructor(address to) ERC20("CLACK Test", "tCLACK") {
        _mint(to, 1_000_000_000 ether);
    }
}
