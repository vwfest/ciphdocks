// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity ^0.8.24;

/// @title CiphDocksAgentWallet
/// @notice Spend-capped smart wallet for autonomous agents on Base.
///
/// - Hard on-chain per-call USDC limit.
/// - Rolling 24h USDC limit tracked via a fixed 25-bucket hourly ring buffer (strictly conservative >=24h window)
///   (O(24) constant time and storage, immune to tiny-spend array DoS).
/// - Owner key rotation that keeps the wallet address, balance and history.
/// - Signature checks go through ISignatureVerifier, so the scheme can be
///   swapped by deploying a wallet with a different verifier (immutable per wallet).
/// - No approve() or arbitrary call() surface that could bypass spend caps.
/// - The owner may withdraw without spend caps by signing a withdraw message,
///   because the caps exist to limit the autonomous agent, not the owner.

interface IERC20Min {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Modular signature verification interface.
interface ISignatureVerifier {
    /// @param signer encoded signer identity (ECDSA: 20-byte address)
    function verify(bytes32 digest, bytes calldata signature, bytes calldata signer) external view returns (bool);
    function scheme() external pure returns (string memory);
}

/// @notice ECDSA verifier over EIP-191 personal-sign digests.
contract EcdsaSignatureVerifier is ISignatureVerifier {
    function scheme() external pure returns (string memory) {
        return "ecdsa-secp256k1";
    }

    function verify(bytes32 digest, bytes calldata signature, bytes calldata signer) external pure returns (bool) {
        if (signature.length != 65 || signer.length != 20) return false;
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) return false;
        // Reject high-s malleable signatures.
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return false;
        bytes32 ethDigest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        address recovered = ecrecover(ethDigest, v, r, s);
        return recovered != address(0) && recovered == address(bytes20(signer));
    }
}

contract CiphDocksAgentWallet {
    uint256 private constant WINDOW_HOURS = 25;

    struct HourBucket {
        uint64 hourId;
        uint256 amount;
    }

    IERC20Min public immutable usdc;
    ISignatureVerifier public immutable verifier;

    bytes public owner;            // encoded signer identity
    uint256 public perCallCap;
    uint256 public dailyCap;
    uint256 public nonce;
    uint256 public rotationCount;
    uint256 public totalSpent;

    HourBucket[WINDOW_HOURS] private buckets;

    uint256 private locked = 1;

    event Spent(address indexed to, uint256 amount, uint256 nonce);
    event OwnerWithdraw(address indexed to, uint256 amount, uint256 nonce);
    event OwnerRotated(bytes previousOwner, bytes newOwner, uint256 rotationCount);
    event CapsUpdated(uint256 perCallCap, uint256 dailyCap);

    error Reentrant();
    error BadSignature();
    error StaleNonce();
    error InvalidAmount();
    error InvalidCaps();
    error PerCallCapExceeded();
    error DailyCapExceeded();
    error TransferFailed();
    error InvalidConfig();

    modifier nonReentrant() {
        if (locked != 1) revert Reentrant();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(
        IERC20Min usdc_,
        ISignatureVerifier verifier_,
        bytes memory owner_,
        uint256 perCallCap_,
        uint256 dailyCap_
    ) {
        if (address(usdc_) == address(0) || address(verifier_) == address(0) || _isZeroBytes(owner_)) {
            revert InvalidConfig();
        }
        if (perCallCap_ == 0 || dailyCap_ == 0 || perCallCap_ > dailyCap_) revert InvalidCaps();
        usdc = usdc_;
        verifier = verifier_;
        owner = owner_;
        perCallCap = perCallCap_;
        dailyCap = dailyCap_;
    }

    // ------------------------------------------------------------- digests

    function spendDigest(address to, uint256 amount, uint256 nonce_) public view returns (bytes32) {
        return keccak256(abi.encode("ciphdocks-agent-spend-v1", block.chainid, address(this), to, amount, nonce_));
    }

    function withdrawDigest(address to, uint256 amount, uint256 nonce_) public view returns (bytes32) {
        return keccak256(abi.encode("ciphdocks-agent-withdraw-v1", block.chainid, address(this), to, amount, nonce_));
    }

    function rotateDigest(bytes calldata newOwner, uint256 nonce_) public view returns (bytes32) {
        return keccak256(abi.encode("ciphdocks-agent-rotate-v1", block.chainid, address(this), keccak256(newOwner), nonce_));
    }

    function capsDigest(uint256 perCallCap_, uint256 dailyCap_, uint256 nonce_) public view returns (bytes32) {
        return keccak256(abi.encode("ciphdocks-agent-caps-v1", block.chainid, address(this), perCallCap_, dailyCap_, nonce_));
    }

    // -------------------------------------------------------------- spends

    /// @notice Agent spend, authorized by the current owner key and bounded by caps.
    function spend(address to, uint256 amount, uint256 nonce_, bytes calldata signature) external nonReentrant {
        _checkNonce(nonce_);
        if (to == address(0) || to == address(this) || amount == 0) revert InvalidAmount();
        _checkOwnerSig(spendDigest(to, amount, nonce_), signature);
        if (amount > perCallCap) revert PerCallCapExceeded();
        uint64 curHour = uint64(block.timestamp / 1 hours);
        if (_spentInWindow(curHour) + amount > dailyCap) revert DailyCapExceeded();

        nonce = nonce_ + 1;
        totalSpent += amount;
        uint256 slot = curHour % WINDOW_HOURS;
        HourBucket storage b = buckets[slot];
        if (b.hourId == curHour) {
            b.amount += amount;
        } else {
            b.hourId = curHour;
            b.amount = amount;
        }
        _push(to, amount);
        emit Spent(to, amount, nonce_);
    }

    /// @notice Owner withdrawal, authorized by the current owner key, not capped.
    function ownerWithdraw(address to, uint256 amount, uint256 nonce_, bytes calldata signature) external nonReentrant {
        _checkNonce(nonce_);
        if (to == address(0) || to == address(this) || amount == 0) revert InvalidAmount();
        _checkOwnerSig(withdrawDigest(to, amount, nonce_), signature);
        nonce = nonce_ + 1;
        _push(to, amount);
        emit OwnerWithdraw(to, amount, nonce_);
    }

    /// @notice Rotate the owner key. Signed by the current owner. Address and history stay.
    function rotateOwner(bytes calldata newOwner, uint256 nonce_, bytes calldata signature) external nonReentrant {
        _checkNonce(nonce_);
        if (_isZeroBytes(newOwner) || keccak256(newOwner) == keccak256(owner)) revert InvalidConfig();
        _checkOwnerSig(rotateDigest(newOwner, nonce_), signature);
        bytes memory previous = owner;
        owner = newOwner;
        nonce = nonce_ + 1;
        rotationCount += 1;
        emit OwnerRotated(previous, newOwner, rotationCount);
    }

    /// @notice Change caps. Signed by the current owner.
    function setCaps(uint256 perCallCap_, uint256 dailyCap_, uint256 nonce_, bytes calldata signature) external nonReentrant {
        _checkNonce(nonce_);
        if (perCallCap_ == 0 || dailyCap_ == 0 || perCallCap_ > dailyCap_) revert InvalidCaps();
        _checkOwnerSig(capsDigest(perCallCap_, dailyCap_, nonce_), signature);
        perCallCap = perCallCap_;
        dailyCap = dailyCap_;
        nonce = nonce_ + 1;
        emit CapsUpdated(perCallCap_, dailyCap_);
    }

    // --------------------------------------------------------------- views

    function spentLast24h() public view returns (uint256) {
        return _spentInWindow(uint64(block.timestamp / 1 hours));
    }

    function balance() external view returns (uint256) {
        return usdc.balanceOf(address(this));
    }

    // ------------------------------------------------------------ internal

    function _spentInWindow(uint64 curHour) private view returns (uint256 sum) {
        for (uint256 i = 0; i < WINDOW_HOURS; i++) {
            HourBucket storage b = buckets[i];
            if (b.amount > 0 && b.hourId <= curHour && curHour - b.hourId < WINDOW_HOURS) {
                sum += b.amount;
            }
        }
    }

    function _isZeroBytes(bytes memory data) private pure returns (bool) {
        if (data.length == 0) return true;
        for (uint256 i = 0; i < data.length; i++) {
            if (data[i] != 0) return false;
        }
        return true;
    }

    function _checkNonce(uint256 nonce_) private view {
        if (nonce_ != nonce) revert StaleNonce();
    }

    function _checkOwnerSig(bytes32 digest, bytes calldata signature) private view {
        if (!verifier.verify(digest, signature, owner)) revert BadSignature();
    }

    function _push(address to, uint256 amount) private {
        (bool ok, bytes memory ret) = address(usdc).call(abi.encodeCall(IERC20Min.transfer, (to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
