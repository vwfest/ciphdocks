// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity ^0.8.24;

/// @title CiphDocksAuctionEscrow
/// @notice Non-custodial USDC escrow for CiphDocks on Base (chain IDs 8453 / 84532).
///
/// Two auction kinds share one lifecycle:
///  - Forward ERC-20 token launch: bidders commit a Groth16 bid-validity proof and
///    escrow the auction's USDC cap. After the commit window they reveal (price, salt).
///    Clearing uses one uniform price: bids above it fill fully, bids at it fill
///    pro-rata, bids below it are refunded in full. Optional auto-LP seeding reserves
///    a share of raised USDC plus seller-reserved launch tokens for a pool.
///  - Reverse agent auction: the poster escrows max_budget USDC. Agents commit a
///    Groth16 proof and reveal. The lowest valid revealed bid wins.
///
/// Security invariants:
///  - No function lets any admin withdraw escrowed funds. Every payout is a pull
///    credit that only the owed account can claim.
///  - bidderHash is derived on-chain from msg.sender, preventing proof front-running.
///  - pauseNewAuctions only blocks creation of new auctions.
///  - clear() is permissionless after the reveal deadline.
///  - emergencyCancel() is permissionless after cancelAfter, so funds cannot be trapped.
///  - LP seeding validates lpToken != usdc/launchToken, tracks locked LP deltas,
///    enforces minLpOut slippage protection, and credits unspent residuals to seller.
///  - Fee-on-transfer tokens are rejected via balance-delta checks on deposit.
///  - Solidity 0.8 checked arithmetic throughout; nonReentrant on all token flows.

interface IERC20Min {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IBidVerifier {
    function verifyProof(
        uint256[2] calldata pA,
        uint256[2][2] calldata pB,
        uint256[2] calldata pC,
        uint256[6] calldata pubSignals
    ) external view returns (bool);
}

/// @notice Pool seeding adapter (Uniswap V2 or Aerodrome style). It receives the
/// reserved tokens from the escrow and must send the minted LP tokens back to it.
interface ILpSeeder {
    function seed(
        address launchToken,
        address usdc,
        uint256 tokenAmount,
        uint256 usdcAmount
    ) external returns (address lpToken, uint256 lpAmount);
}

contract CiphDocksAuctionEscrow {
    // ---------------------------------------------------------------- types

    enum Kind { ForwardLaunch, ReverseAgent }
    enum Status { Open, Cleared, Cancelled }
    enum LpDisposition { Lock, Burn }
    enum LpStatus { None, Reserved, Seeded, Released }

    struct LpConfig {
        uint16 usdcBps;          // share of raised USDC reserved for the pool (1..10000)
        uint256 tokenReserve;    // launch tokens the seller reserves for the pool
        LpDisposition disposition;
        uint256 minLpOut;        // minimum newly minted LP tokens required on seedLp
    }

    struct Auction {
        Kind kind;
        Status status;
        address creator;
        address launchToken;
        uint256 maxBudget;       // forward: per-bidder USDC cap; reverse: escrowed budget
        uint256 saleSupply;      // forward only
        uint64 commitDeadline;
        uint64 revealDeadline;
        uint64 cancelAfter;
        uint256 clearingPrice;
        uint256 raisedUsdc;
        uint256 soldTokens;
        address winner;
        uint256 winningBid;
        // LP
        bool lpEnabled;
        uint16 lpUsdcBps;
        uint256 lpTokenReserve;
        LpDisposition lpDisposition;
        uint256 lpMinOut;
        LpStatus lpStatus;
        uint256 lpUsdcReserved;
        uint64 lpSeedDeadline;
        address lpToken;
        uint256 lpAmount;
    }

    struct Bid {
        bool exists;
        bool revealed;
        bool settled;
        uint256 bidderHash;
        uint256 commitment;
        uint256 escrowed;
        uint256 amount;       // revealed price (forward) or bid (reverse)
        uint256 allocation;   // forward tokens allocated
        uint256 payment;      // forward USDC paid
    }

    // ------------------------------------------------------------ constants

    uint64 public constant CANCEL_GRACE = 1 days;
    uint64 public constant LP_SEED_WINDOW = 7 days;
    uint256 public constant MAX_BIDDERS = 128;
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;
    bytes4 private constant POSEIDON6_SELECTOR = 0xf5b4a788; // poseidon(uint256[6])
    uint256 private constant BN254_FR =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    // -------------------------------------------------------------- storage

    IERC20Min public immutable usdc;
    IBidVerifier public immutable verifier;
    address public immutable poseidon6;
    ILpSeeder public immutable lpSeeder;
    address public immutable pauseAuthority;
    /// @notice CiphDocks chain registry id is NOT used; the proof binds block.chainid.
    bool public pausedNewAuctions;

    uint256 public nextAuctionId = 1;
    mapping(uint256 => Auction) private auctions;
    mapping(uint256 => mapping(address => Bid)) private bids;
    mapping(uint256 => address[]) private bidders;
    /// @dev auction => owner => token => claimable amount
    mapping(uint256 => mapping(address => mapping(address => uint256))) public claimable;
    /// @dev lpToken => cumulative locked LP balance held by this escrow across all launches
    mapping(address => uint256) public lockedLpBalance;

    uint256 private locked = 1;

    // --------------------------------------------------------------- events

    event AuctionCreated(uint256 indexed auctionId, Kind kind, address indexed creator, uint256 maxBudget);
    event BidCommitted(uint256 indexed auctionId, address indexed bidder, uint256 commitment);
    event BidRevealed(uint256 indexed auctionId, address indexed bidder, uint256 amount);
    event AuctionCleared(uint256 indexed auctionId, uint256 clearingPrice, uint256 raisedUsdc, address winner);
    event AuctionCancelled(uint256 indexed auctionId);
    event Claimed(uint256 indexed auctionId, address indexed owner, address indexed token, uint256 amount);
    event LpSeeded(uint256 indexed auctionId, address lpToken, uint256 lpAmount, LpDisposition disposition);
    event LpReleased(uint256 indexed auctionId);
    event PauseNewAuctionsSet(bool paused);

    // --------------------------------------------------------------- errors

    error Paused();
    error Unauthorized();
    error Reentrant();
    error InvalidDeadlines();
    error InvalidAmount();
    error InvalidConfig();
    error AuctionNotFound();
    error BidNotFound();
    error WrongKind();
    error WrongStatus();
    error CommitClosed();
    error RevealNotOpen();
    error RevealClosed();
    error ClearTooEarly();
    error CancelTooEarly();
    error AlreadyBid();
    error AlreadyRevealed();
    error TooManyBidders();
    error InvalidProof();
    error CommitmentMismatch();
    error InvalidReveal();
    error NothingToClaim();
    error TransferFailed();
    error LpDisabled();
    error LpAlreadySettled();
    error LpWindowClosed();
    error LpWindowOpen();
    error LpNoLiquidity();
    error InvalidLpToken();
    error LpSlippage();

    // ------------------------------------------------------------ modifiers

    modifier nonReentrant() {
        if (locked != 1) revert Reentrant();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(
        IERC20Min usdc_,
        IBidVerifier verifier_,
        address poseidon6_,
        ILpSeeder lpSeeder_,
        address pauseAuthority_
    ) {
        if (address(usdc_) == address(0) || address(verifier_) == address(0) || poseidon6_ == address(0)) {
            revert InvalidConfig();
        }
        usdc = usdc_;
        verifier = verifier_;
        poseidon6 = poseidon6_;
        lpSeeder = lpSeeder_;
        pauseAuthority = pauseAuthority_;
    }

    // ---------------------------------------------------------------- admin

    /// @notice Pause or unpause creation of NEW auctions only.
    function setPauseNewAuctions(bool paused) external {
        if (msg.sender != pauseAuthority) revert Unauthorized();
        pausedNewAuctions = paused;
        emit PauseNewAuctionsSet(paused);
    }

    // -------------------------------------------------------------- create

    function createForwardLaunch(
        address launchToken,
        uint256 saleSupply,
        uint256 maxBudget,
        uint64 commitDeadline,
        uint64 revealDeadline,
        LpConfig calldata lp
    ) external nonReentrant returns (uint256 id) {
        if (pausedNewAuctions) revert Paused();
        if (
            launchToken == address(0) ||
            launchToken == address(usdc) ||
            saleSupply == 0 ||
            maxBudget == 0 ||
            maxBudget > type(uint64).max ||
            nextAuctionId > type(uint64).max
        ) {
            revert InvalidAmount();
        }
        _checkDeadlines(commitDeadline, revealDeadline);
        bool lpEnabled = lp.usdcBps != 0 || lp.tokenReserve != 0 || lp.minLpOut != 0;
        if (lpEnabled) {
            if (
                lp.usdcBps > 10_000 ||
                lp.usdcBps == 0 ||
                lp.tokenReserve == 0 ||
                address(lpSeeder) == address(0)
            ) {
                revert InvalidConfig();
            }
        }
        uint256 deposit = saleSupply + (lpEnabled ? lp.tokenReserve : 0);
        _pull(IERC20Min(launchToken), msg.sender, deposit);

        id = nextAuctionId++;
        Auction storage a = auctions[id];
        a.kind = Kind.ForwardLaunch;
        a.status = Status.Open;
        a.creator = msg.sender;
        a.launchToken = launchToken;
        a.maxBudget = maxBudget;
        a.saleSupply = saleSupply;
        a.commitDeadline = commitDeadline;
        a.revealDeadline = revealDeadline;
        a.cancelAfter = revealDeadline + CANCEL_GRACE;
        if (lpEnabled) {
            a.lpEnabled = true;
            a.lpUsdcBps = lp.usdcBps;
            a.lpTokenReserve = lp.tokenReserve;
            a.lpDisposition = lp.disposition;
            a.lpMinOut = lp.minLpOut;
        }
        emit AuctionCreated(id, Kind.ForwardLaunch, msg.sender, maxBudget);
    }

    function createReverseAuction(
        uint256 maxBudget,
        uint64 commitDeadline,
        uint64 revealDeadline
    ) external nonReentrant returns (uint256 id) {
        if (pausedNewAuctions) revert Paused();
        if (maxBudget == 0 || maxBudget > type(uint64).max || nextAuctionId > type(uint64).max) {
            revert InvalidAmount();
        }
        _checkDeadlines(commitDeadline, revealDeadline);
        _pull(usdc, msg.sender, maxBudget);

        id = nextAuctionId++;
        Auction storage a = auctions[id];
        a.kind = Kind.ReverseAgent;
        a.status = Status.Open;
        a.creator = msg.sender;
        a.maxBudget = maxBudget;
        a.commitDeadline = commitDeadline;
        a.revealDeadline = revealDeadline;
        a.cancelAfter = revealDeadline + CANCEL_GRACE;
        emit AuctionCreated(id, Kind.ReverseAgent, msg.sender, maxBudget);
    }

    function _checkDeadlines(uint64 commitDeadline, uint64 revealDeadline) private view {
        if (
            commitDeadline <= block.timestamp ||
            revealDeadline <= commitDeadline ||
            revealDeadline > type(uint64).max - CANCEL_GRACE
        ) revert InvalidDeadlines();
    }

    // -------------------------------------------------------------- bidding

    /// @notice Canonical 160-bit bidder binding derived on-chain from the bidder's address.
    function bidderBinding(address bidder) public pure returns (uint256) {
        return uint256(uint160(bidder));
    }

    /// @notice Commit a sealed bid. Public inputs are bound to block.chainid,
    /// this contract address, auctionId, maxBudget, and msg.sender.
    function commitBid(
        uint256 auctionId,
        uint256 commitment,
        uint256[2] calldata pA,
        uint256[2][2] calldata pB,
        uint256[2] calldata pC
    ) external nonReentrant {
        Auction storage a = _auction(auctionId);
        if (a.status != Status.Open) revert WrongStatus();
        if (block.timestamp >= a.commitDeadline) revert CommitClosed();
        if (bids[auctionId][msg.sender].exists) revert AlreadyBid();
        if (bidders[auctionId].length >= MAX_BIDDERS) revert TooManyBidders();
        if (commitment == 0 || commitment >= BN254_FR) revert InvalidProof();

        uint256 bHash = bidderBinding(msg.sender);
        uint256[6] memory signals = [
            commitment,
            block.chainid,
            uint256(uint160(address(this))),
            auctionId,
            a.maxBudget,
            bHash
        ];
        if (!verifier.verifyProof(pA, pB, pC, signals)) revert InvalidProof();

        uint256 escrowed = 0;
        if (a.kind == Kind.ForwardLaunch) {
            escrowed = a.maxBudget;
            _pull(usdc, msg.sender, escrowed);
        }
        bids[auctionId][msg.sender] = Bid({
            exists: true,
            revealed: false,
            settled: false,
            bidderHash: bHash,
            commitment: commitment,
            escrowed: escrowed,
            amount: 0,
            allocation: 0,
            payment: 0
        });
        bidders[auctionId].push(msg.sender);
        emit BidCommitted(auctionId, msg.sender, commitment);
    }

    /// @notice Reveal a committed bid by opening the Poseidon commitment.
    function revealBid(uint256 auctionId, uint256 amount, uint256 salt) external {
        Auction storage a = _auction(auctionId);
        if (a.status != Status.Open) revert WrongStatus();
        if (block.timestamp < a.commitDeadline) revert RevealNotOpen();
        if (block.timestamp >= a.revealDeadline) revert RevealClosed();
        if (amount == 0 || amount > a.maxBudget || salt >= BN254_FR) revert InvalidReveal();
        Bid storage b = bids[auctionId][msg.sender];
        if (!b.exists) revert BidNotFound();
        if (b.revealed) revert AlreadyRevealed();

        uint256 expected = _poseidon6([
            block.chainid,
            uint256(uint160(address(this))),
            auctionId,
            b.bidderHash,
            amount,
            salt
        ]);
        if (expected != b.commitment) revert CommitmentMismatch();
        b.revealed = true;
        b.amount = amount;
        emit BidRevealed(auctionId, msg.sender, amount);
    }

    // ------------------------------------------------------------- clearing

    /// @notice Permissionless clearing after the reveal deadline.
    function clear(uint256 auctionId) external nonReentrant {
        Auction storage a = _auction(auctionId);
        if (a.status != Status.Open) revert WrongStatus();
        if (block.timestamp < a.revealDeadline) revert ClearTooEarly();
        if (a.kind == Kind.ForwardLaunch) {
            _clearForward(auctionId, a);
        } else {
            _clearReverse(auctionId, a);
        }
    }

    function _clearForward(uint256 auctionId, Auction storage a) private {
        address[] storage list = bidders[auctionId];
        uint256 n = list.length;
        address token = a.launchToken;
        uint256 supply = a.saleSupply;

        // Collect revealed bids.
        uint256 m = 0;
        address[] memory rb = new address[](n);
        uint256[] memory price = new uint256[](n);
        uint256[] memory dem = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            Bid storage b = bids[auctionId][list[i]];
            if (!b.revealed) continue;
            rb[m] = list[i];
            price[m] = b.amount;
            dem[m] = b.escrowed / b.amount; // tokens affordable at own price
            m++;
        }

        // Insertion sort by price desc, address asc.
        for (uint256 i = 1; i < m; i++) {
            address kb = rb[i];
            uint256 kp = price[i];
            uint256 kd = dem[i];
            uint256 j = i;
            while (j > 0 && (price[j - 1] < kp || (price[j - 1] == kp && rb[j - 1] > kb))) {
                rb[j] = rb[j - 1];
                price[j] = price[j - 1];
                dem[j] = dem[j - 1];
                j--;
            }
            rb[j] = kb;
            price[j] = kp;
            dem[j] = kd;
        }

        uint256 totalDemand = 0;
        for (uint256 i = 0; i < m; i++) totalDemand += dem[i];

        uint256 clearingPrice = 0;
        uint256[] memory alloc = new uint256[](m);
        if (totalDemand > 0 && totalDemand <= supply) {
            clearingPrice = price[m - 1];
            for (uint256 i = 0; i < m; i++) alloc[i] = dem[i];
        } else if (totalDemand > supply) {
            uint256 cum = 0;
            for (uint256 i = 0; i < m; i++) {
                cum += dem[i];
                if (cum >= supply) {
                    clearingPrice = price[i];
                    break;
                }
            }
            uint256 above = 0;
            uint256 atDemand = 0;
            for (uint256 i = 0; i < m; i++) {
                if (price[i] > clearingPrice) above += dem[i];
                else if (price[i] == clearingPrice) atDemand += dem[i];
            }
            uint256 remaining = supply - above;
            for (uint256 i = 0; i < m; i++) {
                if (price[i] > clearingPrice) alloc[i] = dem[i];
                else if (price[i] == clearingPrice) alloc[i] = (remaining * dem[i]) / atDemand;
            }
        }

        uint256 sold = 0;
        uint256 raised = 0;
        for (uint256 i = 0; i < m; i++) {
            Bid storage b = bids[auctionId][rb[i]];
            uint256 pay = alloc[i] * clearingPrice;
            b.allocation = alloc[i];
            b.payment = pay;
            sold += alloc[i];
            raised += pay;
        }

        // Pull credits for every bidder: allocated tokens + USDC refund.
        for (uint256 i = 0; i < n; i++) {
            address bidder = list[i];
            Bid storage b = bids[auctionId][bidder];
            b.settled = true;
            if (b.allocation > 0) claimable[auctionId][bidder][token] += b.allocation;
            uint256 refund = b.escrowed - b.payment;
            if (refund > 0) claimable[auctionId][bidder][address(usdc)] += refund;
        }

        // Seller proceeds, minus LP reservation.
        uint256 sellerUsdc = raised;
        if (a.lpEnabled) {
            uint256 lpUsdc = (raised * a.lpUsdcBps) / 10_000;
            if (lpUsdc > 0) {
                sellerUsdc = raised - lpUsdc;
                a.lpUsdcReserved = lpUsdc;
                a.lpStatus = LpStatus.Reserved;
                a.lpSeedDeadline = uint64(block.timestamp) + LP_SEED_WINDOW;
            } else {
                // No USDC available for LP seeding: return LP token reserve immediately.
                a.lpStatus = LpStatus.Released;
                claimable[auctionId][a.creator][token] += a.lpTokenReserve;
            }
        }
        if (sellerUsdc > 0) claimable[auctionId][a.creator][address(usdc)] += sellerUsdc;
        uint256 unsold = supply - sold;
        if (unsold > 0) claimable[auctionId][a.creator][token] += unsold;

        a.status = Status.Cleared;
        a.clearingPrice = clearingPrice;
        a.raisedUsdc = raised;
        a.soldTokens = sold;
        emit AuctionCleared(auctionId, clearingPrice, raised, address(0));
    }

    function _clearReverse(uint256 auctionId, Auction storage a) private {
        address[] storage list = bidders[auctionId];
        address winner = address(0);
        uint256 winning = 0;
        for (uint256 i = 0; i < list.length; i++) {
            Bid storage b = bids[auctionId][list[i]];
            if (!b.revealed) continue;
            if (winner == address(0) || b.amount < winning || (b.amount == winning && list[i] < winner)) {
                winner = list[i];
                winning = b.amount;
            }
        }
        if (winner == address(0)) {
            claimable[auctionId][a.creator][address(usdc)] += a.maxBudget;
            a.status = Status.Cancelled;
            emit AuctionCancelled(auctionId);
            return;
        }
        claimable[auctionId][winner][address(usdc)] += winning;
        uint256 refund = a.maxBudget - winning;
        if (refund > 0) claimable[auctionId][a.creator][address(usdc)] += refund;
        a.status = Status.Cleared;
        a.winner = winner;
        a.winningBid = winning;
        emit AuctionCleared(auctionId, winning, winning, winner);
    }

    /// @notice Permissionless timeout cancel for an auction nobody cleared.
    function emergencyCancel(uint256 auctionId) external nonReentrant {
        Auction storage a = _auction(auctionId);
        if (a.status != Status.Open) revert WrongStatus();
        if (block.timestamp < a.cancelAfter) revert CancelTooEarly();
        if (a.kind == Kind.ForwardLaunch) {
            address[] storage list = bidders[auctionId];
            for (uint256 i = 0; i < list.length; i++) {
                Bid storage b = bids[auctionId][list[i]];
                if (b.escrowed > 0) claimable[auctionId][list[i]][address(usdc)] += b.escrowed;
            }
            uint256 tokens = a.saleSupply + (a.lpEnabled ? a.lpTokenReserve : 0);
            claimable[auctionId][a.creator][a.launchToken] += tokens;
        } else {
            claimable[auctionId][a.creator][address(usdc)] += a.maxBudget;
        }
        a.status = Status.Cancelled;
        emit AuctionCancelled(auctionId);
    }

    // ---------------------------------------------------------------- claims

    /// @notice Withdraw-always pull claim of the caller's credit.
    function claim(uint256 auctionId, address token) external nonReentrant returns (uint256 amount) {
        amount = claimable[auctionId][msg.sender][token];
        if (amount == 0) revert NothingToClaim();
        claimable[auctionId][msg.sender][token] = 0;
        _push(IERC20Min(token), msg.sender, amount);
        emit Claimed(auctionId, msg.sender, token, amount);
    }

    // -------------------------------------------------------------- LP hook

    /// @notice Permissionless LP seeding within the seed window.
    /// Reserved USDC + launch tokens go to the immutable seeder; LP tokens come
    /// back here and are locked in this contract forever or burned. No function
    /// can withdraw locked LP tokens.
    function seedLp(uint256 auctionId) external nonReentrant {
        Auction storage a = _auction(auctionId);
        if (a.kind != Kind.ForwardLaunch) revert WrongKind();
        if (a.status != Status.Cleared) revert WrongStatus();
        if (!a.lpEnabled) revert LpDisabled();
        if (a.lpStatus != LpStatus.Reserved) revert LpAlreadySettled();
        if (block.timestamp > a.lpSeedDeadline) revert LpWindowClosed();
        if (a.lpUsdcReserved == 0) revert LpNoLiquidity();

        address token = a.launchToken;
        uint256 tokenAmount = a.lpTokenReserve;
        uint256 usdcAmount = a.lpUsdcReserved;
        a.lpStatus = LpStatus.Seeded;

        uint256 tokenBefore = IERC20Min(token).balanceOf(address(this));
        uint256 usdcBefore = usdc.balanceOf(address(this));

        _forceApprove(IERC20Min(token), address(lpSeeder), tokenAmount);
        _forceApprove(usdc, address(lpSeeder), usdcAmount);
        (address lpToken, uint256 lpAmount) = lpSeeder.seed(token, address(usdc), tokenAmount, usdcAmount);
        _forceApprove(IERC20Min(token), address(lpSeeder), 0);
        _forceApprove(usdc, address(lpSeeder), 0);

        if (lpToken == address(0) || lpToken == address(usdc) || lpToken == token) {
            revert InvalidLpToken();
        }
        if (lpAmount == 0) revert LpNoLiquidity();

        uint256 tokenAfter = IERC20Min(token).balanceOf(address(this));
        uint256 usdcAfter = usdc.balanceOf(address(this));
        if (tokenAfter > tokenBefore || usdcAfter > usdcBefore) revert TransferFailed();
        uint256 tokenSpent = tokenBefore - tokenAfter;
        uint256 usdcSpent = usdcBefore - usdcAfter;
        if (tokenSpent == 0 || usdcSpent == 0 || tokenSpent > tokenAmount || usdcSpent > usdcAmount) {
            revert TransferFailed();
        }

        // Credit any unspent LP dust back to the seller so nothing is trapped.
        if (tokenAmount > tokenSpent) {
            claimable[auctionId][a.creator][token] += (tokenAmount - tokenSpent);
        }
        if (usdcAmount > usdcSpent) {
            claimable[auctionId][a.creator][address(usdc)] += (usdcAmount - usdcSpent);
        }

        // Verify newly received LP tokens strictly above any previously locked LP balance.
        uint256 lpBal = IERC20Min(lpToken).balanceOf(address(this));
        uint256 prevLocked = lockedLpBalance[lpToken];
        if (lpBal <= prevLocked) revert LpNoLiquidity();
        uint256 actualLp = lpBal - prevLocked;
        if (actualLp < lpAmount) revert LpNoLiquidity();
        if (actualLp < a.lpMinOut) revert LpSlippage();

        if (a.lpDisposition == LpDisposition.Burn) {
            _push(IERC20Min(lpToken), BURN_ADDRESS, actualLp);
        } else {
            lockedLpBalance[lpToken] = prevLocked + actualLp;
        }
        a.lpToken = lpToken;
        a.lpAmount = actualLp;
        emit LpSeeded(auctionId, lpToken, actualLp, a.lpDisposition);
    }

    /// @notice If seeding did not happen within the window, anyone can return the
    /// reserved funds to the seller as pull credit.
    function releaseUnseededLp(uint256 auctionId) external nonReentrant {
        Auction storage a = _auction(auctionId);
        if (a.lpStatus != LpStatus.Reserved) revert LpAlreadySettled();
        if (block.timestamp <= a.lpSeedDeadline) revert LpWindowOpen();
        a.lpStatus = LpStatus.Released;
        claimable[auctionId][a.creator][address(usdc)] += a.lpUsdcReserved;
        claimable[auctionId][a.creator][a.launchToken] += a.lpTokenReserve;
        emit LpReleased(auctionId);
    }

    // ---------------------------------------------------------------- views

    function getAuction(uint256 auctionId) external view returns (Auction memory) {
        return _auction(auctionId);
    }

    function getBid(uint256 auctionId, address bidder) external view returns (Bid memory) {
        return bids[auctionId][bidder];
    }

    function getBidders(uint256 auctionId) external view returns (address[] memory) {
        return bidders[auctionId];
    }

    // ------------------------------------------------------------- internal

    function _auction(uint256 auctionId) private view returns (Auction storage a) {
        a = auctions[auctionId];
        if (a.creator == address(0)) revert AuctionNotFound();
    }

    function _poseidon6(uint256[6] memory input) private view returns (uint256 out) {
        (bool ok, bytes memory ret) = poseidon6.staticcall(abi.encodeWithSelector(POSEIDON6_SELECTOR, input));
        if (!ok || ret.length != 32) revert CommitmentMismatch();
        out = abi.decode(ret, (uint256));
    }

    function _pull(IERC20Min token, address from, uint256 amount) private {
        uint256 before = token.balanceOf(address(this));
        _call(address(token), abi.encodeCall(IERC20Min.transferFrom, (from, address(this), amount)));
        if (token.balanceOf(address(this)) - before != amount) revert TransferFailed();
    }

    function _push(IERC20Min token, address to, uint256 amount) private {
        _call(address(token), abi.encodeCall(IERC20Min.transfer, (to, amount)));
    }

    function _forceApprove(IERC20Min token, address spender, uint256 amount) private {
        if (amount > 0) {
            _call(address(token), abi.encodeCall(IERC20Min.approve, (spender, 0)));
        }
        _call(address(token), abi.encodeCall(IERC20Min.approve, (spender, amount)));
    }

    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
