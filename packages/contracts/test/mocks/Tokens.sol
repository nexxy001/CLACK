// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";

contract MockToken is ERC20 {
    uint8 private immutable _decimals;

    constructor(uint8 decimals_) ERC20("Token", "TKN") {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @dev Stands in for a negative rebase.
    function shrink(address holder, uint256 amount) external {
        _burn(holder, amount);
    }
}

contract BurnableClack is ERC20Burnable {
    constructor() ERC20("CLACK", "CLACK") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Has a `burn` that silently does nothing.
contract FakeBurnClack is MockToken(18) {
    function burn(uint256) external {}
}

/// @dev Burns less than it was asked to.
contract PartialBurnClack is MockToken(18) {
    function burn(uint256 amount) external {
        _burn(msg.sender, amount / 2);
    }
}

/// @dev Takes 1% of every transfer.
contract FeeToken is MockToken(18) {
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            super._update(from, address(0), value / 100);
            value -= value / 100;
        }
        super._update(from, to, value);
    }
}

/// @dev Like USDT: returns nothing, and refuses to change a non-zero allowance.
contract NoReturnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        require(amount == 0 || allowance[msg.sender][spender] == 0, "reset first");
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        _move(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external {
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
    }

    function _move(address from, address to, uint256 amount) private {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

/// @dev Reports failure by returning false instead of reverting.
contract FalseToken is MockToken(18) {
    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return false;
    }
}

contract MockAgentRegistry is ERC721("AgentIdentity", "AGENT") {
    function mint(address to, uint256 id) external {
        _mint(to, id);
    }
}
