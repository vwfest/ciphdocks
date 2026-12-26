// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity ^0.8.24;

/// @title CiphDocksV2LpSeeder
/// @notice Uniswap V2 / Aerodrome volatile-pair adapter for CiphDocks escrow LP seeding.
///
/// The escrow calls ILpSeeder.seed, which this adapter implements as seed().
/// seedLp is the explicit guarded entry used by the escrow-compatible seed path.
/// Only the immutable escrow may invoke seeding.
///
/// Hardening:
/// - immutable escrow, router, factory
/// - only escrow
/// - reentrancy guard
/// - factory.getPair verification; reject zero pair and token aliasing
/// - slippage bounds: min USDC used, min token used, min LP minted
/// - deadline
/// - zero-before-approve and reset router allowances to 0 after addLiquidity
/// - return unspent residuals to escrow in the same transaction
/// - reject fake LP tokens that are not the canonical pair

interface IERC20Seeder {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function allowance(address owner, address spender) external view returns (uint256);
}

interface IUniswapV2Factory {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
    function createPair(address tokenA, address tokenB) external returns (address pair);
}

interface IUniswapV2Pair {
    function token0() external view returns (address);
    function token1() external view returns (address);
}

interface IUniswapV2Router {
    function factory() external view returns (address);
    function addLiquidity(
        address tokenA,
        address tokenB,
        uint256 amountADesired,
        uint256 amountBDesired,
        uint256 amountAMin,
        uint256 amountBMin,
        address to,
        uint256 deadline
    ) external returns (uint256 amountA, uint256 amountB, uint256 liquidity);
}

contract CiphDocksV2LpSeeder {
    address public escrow;
    address public immutable binder;
    bool public escrowBound;
    address public immutable router;
    address public immutable factory;
    address public immutable usdc;

    uint256 public minUsdc;
    uint256 public minToken;
    uint256 public minLpOut;
    uint256 public deadlineWindow;

    uint256 private locked = 1;

    error Unauthorized();
    error Reentrant();
    error InvalidConfig();
    error InvalidPair();
    error DeadlinePassed();
    error Slippage();
    error TransferFailed();
    error ZeroAmount();

    modifier nonReentrant() {
        if (locked != 1) revert Reentrant();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(address escrow_, address router_, address factory_, address usdc_) {
        if (router_ == address(0) || factory_ == address(0) || usdc_ == address(0)) {
            revert InvalidConfig();
        }
        if (router_.code.length == 0 || factory_.code.length == 0) revert InvalidConfig();
        escrow = escrow_;
        binder = msg.sender;
        escrowBound = escrow_ != address(0);
        router = router_;
        factory = factory_;
        usdc = usdc_;
        deadlineWindow = 15 minutes;
    }

    /// @notice One-time bind of the escrow. The seeder must be deployed before the
    /// escrow, so the escrow address is bound immediately after the escrow is deployed.
    /// Only the deployer may bind, and only once.
    function bindEscrow(address escrow_) external {
        if (msg.sender != binder || escrowBound || escrow_ == address(0)) revert Unauthorized();
        escrow = escrow_;
        escrowBound = true;
    }

    /// @notice Configure default slippage floors used when the escrow calls seed().
    /// Only the bound escrow may configure.
    function configure(uint256 minUsdc_, uint256 minToken_, uint256 minLpOut_, uint256 deadlineWindow_) external {
        if (msg.sender != escrow) revert Unauthorized();
        minUsdc = minUsdc_;
        minToken = minToken_;
        minLpOut = minLpOut_;
        if (deadlineWindow_ != 0) deadlineWindow = deadlineWindow_;
    }

    /// @notice Existing escrow interface. Uses stored slippage floors.
    function seed(
        address launchToken,
        address usdc_,
        uint256 tokenAmount,
        uint256 usdcAmount
    ) external returns (address lpToken, uint256 lpAmount) {
        return _seed(launchToken, usdc_, tokenAmount, usdcAmount, minToken, minUsdc, minLpOut, block.timestamp + deadlineWindow);
    }

    /// @notice Explicit seeding entry with caller-supplied slippage bounds.
    function seedLp(
        address launchToken,
        uint256 tokenAmount,
        uint256 usdcAmount,
        uint256 minToken_,
        uint256 minUsdc_,
        uint256 minLpOut_,
        uint256 deadline
    ) external nonReentrant returns (address lpToken, uint256 lpAmount) {
        if (msg.sender != escrow) revert Unauthorized();
        return _seedInner(launchToken, usdc, tokenAmount, usdcAmount, minToken_, minUsdc_, minLpOut_, deadline);
    }

    function _seed(
        address launchToken,
        address usdc_,
        uint256 tokenAmount,
        uint256 usdcAmount,
        uint256 minToken_,
        uint256 minUsdc_,
        uint256 minLpOut_,
        uint256 deadline
    ) private nonReentrant returns (address, uint256) {
        if (msg.sender != escrow) revert Unauthorized();
        return _seedInner(launchToken, usdc_, tokenAmount, usdcAmount, minToken_, minUsdc_, minLpOut_, deadline);
    }

    function _seedInner(
        address launchToken,
        address usdc_,
        uint256 tokenAmount,
        uint256 usdcAmount,
        uint256 minToken_,
        uint256 minUsdc_,
        uint256 minLpOut_,
        uint256 deadline
    ) private returns (address lpToken, uint256 lpAmount) {
        if (usdc_ != usdc) revert InvalidConfig();
        if (launchToken == address(0) || launchToken == usdc) revert InvalidConfig();
        if (tokenAmount == 0 || usdcAmount == 0) revert ZeroAmount();
        if (block.timestamp > deadline) revert DeadlinePassed();

        uint256 tokenBefore = IERC20Seeder(launchToken).balanceOf(address(this));
        uint256 usdcBefore = IERC20Seeder(usdc).balanceOf(address(this));

        _pull(launchToken, escrow, tokenAmount);
        _pull(usdc, escrow, usdcAmount);

        address pair = IUniswapV2Factory(factory).getPair(usdc, launchToken);
        if (pair == address(0)) {
            pair = IUniswapV2Factory(factory).createPair(usdc, launchToken);
        }
        if (pair == address(0) || pair == usdc || pair == launchToken || pair == address(this) || pair == escrow) {
            revert InvalidPair();
        }
        address t0 = IUniswapV2Pair(pair).token0();
        address t1 = IUniswapV2Pair(pair).token1();
        if (!((t0 == usdc && t1 == launchToken) || (t0 == launchToken && t1 == usdc))) revert InvalidPair();

        uint256 pairLpBefore = IERC20Seeder(pair).balanceOf(address(this));

        _approveExact(launchToken, router, tokenAmount);
        _approveExact(usdc, router, usdcAmount);

        (uint256 usedToken, uint256 usedUsdc, uint256 liquidity) = IUniswapV2Router(router).addLiquidity(
            launchToken,
            usdc,
            tokenAmount,
            usdcAmount,
            minToken_,
            minUsdc_,
            address(this),
            deadline
        );

        _approveExact(launchToken, router, 0);
        _approveExact(usdc, router, 0);

        if (usedToken < minToken_ || usedUsdc < minUsdc_) revert Slippage();
        if (liquidity < minLpOut_ || liquidity == 0) revert Slippage();

        uint256 pairLpAfter = IERC20Seeder(pair).balanceOf(address(this));
        if (pairLpAfter <= pairLpBefore) revert InvalidPair();
        uint256 actualLp = pairLpAfter - pairLpBefore;
        if (actualLp < liquidity || actualLp < minLpOut_) revert Slippage();

        // Send minted LP to the escrow. Escrow locks or burns it.
        _safeTransfer(pair, escrow, actualLp);

        // Return residuals to escrow.
        uint256 tokenLeft = IERC20Seeder(launchToken).balanceOf(address(this));
        uint256 usdcLeft = IERC20Seeder(usdc).balanceOf(address(this));
        uint256 tokenReceived = tokenLeft > tokenBefore ? tokenLeft - tokenBefore : tokenLeft;
        uint256 usdcReceived = usdcLeft > usdcBefore ? usdcLeft - usdcBefore : usdcLeft;
        // After pulling tokenAmount/usdcAmount, leftovers are current balances of those tokens.
        tokenReceived;
        usdcReceived;
        if (tokenLeft > tokenBefore) {
            uint256 extra = tokenLeft - tokenBefore;
            if (extra > 0) _safeTransfer(launchToken, escrow, extra);
        } else if (tokenLeft > 0 && tokenBefore == 0) {
            _safeTransfer(launchToken, escrow, tokenLeft);
        }
        if (usdcLeft > usdcBefore) {
            uint256 extraU = usdcLeft - usdcBefore;
            if (extraU > 0) _safeTransfer(usdc, escrow, extraU);
        } else if (usdcLeft > 0 && usdcBefore == 0) {
            _safeTransfer(usdc, escrow, usdcLeft);
        }

        lpToken = pair;
        lpAmount = actualLp;
    }

    function _pull(address token, address from, uint256 amount) private {
        uint256 before = IERC20Seeder(token).balanceOf(address(this));
        _call(token, abi.encodeWithSelector(IERC20Seeder.transferFrom.selector, from, address(this), amount));
        if (IERC20Seeder(token).balanceOf(address(this)) - before != amount) revert TransferFailed();
    }

    function _approveExact(address token, address spender, uint256 amount) private {
        uint256 current = IERC20Seeder(token).allowance(address(this), spender);
        if (current != 0) {
            _call(token, abi.encodeWithSelector(IERC20Seeder.approve.selector, spender, 0));
        }
        if (amount != 0) {
            _call(token, abi.encodeWithSelector(IERC20Seeder.approve.selector, spender, amount));
        }
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        if (amount == 0) return;
        _call(token, abi.encodeWithSelector(IERC20Seeder.transfer.selector, to, amount));
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
