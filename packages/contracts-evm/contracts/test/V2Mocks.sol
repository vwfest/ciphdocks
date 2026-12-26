// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity ^0.8.24;

interface IERC20T {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

contract MockV2Pair {
    address public token0;
    address public token1;
    mapping(address => uint256) public balanceOf;

    constructor(address a, address b) {
        token0 = a;
        token1 = b;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract MockV2Factory {
    mapping(bytes32 => address) public pairs;
    address public overridePair;
    bool public createZero;

    function setOverride(address p) external { overridePair = p; }
    function setCreateZero(bool v) external { createZero = v; }

    function _key(address a, address b) private pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }

    function getPair(address a, address b) external view returns (address) {
        if (overridePair != address(0)) return overridePair;
        return pairs[_key(a, b)];
    }

    function createPair(address a, address b) external returns (address) {
        if (createZero) return address(0);
        MockV2Pair p = new MockV2Pair(a, b);
        pairs[_key(a, b)] = address(p);
        return address(p);
    }

    function register(address a, address b, address p) external {
        pairs[_key(a, b)] = p;
    }
}

interface IFactoryGet {
    function getPair(address, address) external view returns (address);
}

interface IMint {
    function mint(address to, uint256 amount) external;
}

contract MockV2Router {
    address public immutable factory;
    uint8 public mode; // 0 normal, 1 mint nothing, 2 partial fill, 3 reenter
    address public reenterTarget;
    bytes public reenterData;
    bool public lastReenterOk;

    constructor(address factory_) { factory = factory_; }

    function setMode(uint8 m) external { mode = m; }
    function setReenter(address t, bytes calldata d) external { reenterTarget = t; reenterData = d; }

    function addLiquidity(
        address tokenA,
        address tokenB,
        uint256 amountADesired,
        uint256 amountBDesired,
        uint256 amountAMin,
        uint256 amountBMin,
        address to,
        uint256 deadline
    ) external returns (uint256, uint256, uint256) {
        require(block.timestamp <= deadline, "deadline");
        uint256 useA = amountADesired;
        uint256 useB = amountBDesired;
        if (mode == 2) {
            useA = amountADesired / 2;
            useB = amountBDesired / 2;
        }
        require(IERC20T(tokenA).transferFrom(msg.sender, address(this), useA), "a");
        require(IERC20T(tokenB).transferFrom(msg.sender, address(this), useB), "b");
        if (useA < amountAMin || useB < amountBMin) revert("slippage");
        if (mode == 3) {
            (bool ok,) = reenterTarget.call(reenterData);
            lastReenterOk = ok;
        }
        if (mode == 1) {
            return (useA, useB, 0);
        }
        address pair = IFactoryGet(factory).getPair(tokenA, tokenB);
        if (pair != address(0) && pair.code.length > 0) {
            try IMint(pair).mint(to, useA + useB) {} catch {}
        }
        return (useA, useB, useA + useB);
    }
}
