// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity ^0.8.24;

contract MockERC20 {
    string public name;
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory name_) { name = name_; }

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "bal");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "bal");
        require(allowance[from][msg.sender] >= amount, "allow");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Fee-on-transfer ERC20 (takes 10% burn fee on transferFrom) to verify escrow rejects it.
contract FeeOnTransferERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        uint256 fee = amount / 10;
        balanceOf[to] += (amount - fee);
        return true;
    }
}

/// @notice Reentrant ERC20 that attempts to re-enter a target callback during transfer.
contract ReentrantERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public attackTarget;
    bytes public attackCalldata;
    bool public armed;
    bool public reentered;

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
    function arm(address target, bytes calldata data) external {
        attackTarget = target;
        attackCalldata = data;
        armed = true;
        reentered = false;
    }
    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }
    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (armed) {
            armed = false;
            (bool ok,) = attackTarget.call(attackCalldata);
            reentered = ok;
        }
        return true;
    }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

interface IERC20T {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

contract MockLpSeeder {
    MockERC20 public immutable lpToken;
    constructor() { lpToken = new MockERC20("LP"); }

    function seed(
        address launchToken,
        address usdc,
        uint256 tokenAmount,
        uint256 usdcAmount
    ) external returns (address, uint256) {
        require(IERC20T(launchToken).transferFrom(msg.sender, address(this), tokenAmount), "t");
        require(IERC20T(usdc).transferFrom(msg.sender, address(this), usdcAmount), "u");
        uint256 minted = tokenAmount + usdcAmount;
        lpToken.mint(msg.sender, minted);
        return (address(lpToken), minted);
    }
}

/// @notice Adversarial LP seeder configurable to test token aliasing, 0-mint spoofing,
/// slippage failure, and reentrancy during seedLp.
contract MaliciousLpSeeder {
    MockERC20 public immutable lpToken;
    uint8 public mode; // 1 = return usdc as lpToken, 2 = mint 0 new LP (spoof), 3 = low LP (slippage), 4 = reenter
    address public reenterTarget;
    bytes public reenterData;

    constructor() { lpToken = new MockERC20("BAD_LP"); }

    function setMode(uint8 m) external { mode = m; }
    function setReenter(address t, bytes calldata d) external { reenterTarget = t; reenterData = d; }

    function seed(
        address launchToken,
        address usdc,
        uint256 tokenAmount,
        uint256 usdcAmount
    ) external returns (address, uint256) {
        require(IERC20T(launchToken).transferFrom(msg.sender, address(this), tokenAmount), "t");
        require(IERC20T(usdc).transferFrom(msg.sender, address(this), usdcAmount), "u");
        if (mode == 1) {
            return (usdc, 100);
        } else if (mode == 2) {
            return (address(lpToken), 100); // minted 0 new LP!
        } else if (mode == 3) {
            lpToken.mint(msg.sender, 1); // way below minLpOut
            return (address(lpToken), 1);
        } else if (mode == 4) {
            lpToken.mint(msg.sender, 1000);
            (bool ok,) = reenterTarget.call(reenterData);
            require(!ok, "reentrancy succeeded!");
            return (address(lpToken), 1000);
        }
        lpToken.mint(msg.sender, tokenAmount + usdcAmount);
        return (address(lpToken), tokenAmount + usdcAmount);
    }
}
