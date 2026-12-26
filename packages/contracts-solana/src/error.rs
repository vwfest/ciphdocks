//! Program error codes (stable, returned as custom program errors on-chain).

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    InvalidInstruction = 1,
    NotSigner = 2,
    NotWritable = 3,
    InvalidPda = 4,
    WrongOwner = 5,
    InvalidMint = 6,
    InvalidTokenProgram = 7,
    InvalidTokenAccount = 8,
    Paused = 9,
    InvalidAmount = 10,
    InvalidDeadlines = 11,
    AuctionNotFound = 12,
    BidNotFound = 13,
    WrongStatus = 14,
    CommitClosed = 15,
    RevealNotOpen = 16,
    RevealClosed = 17,
    ClearTooEarly = 18,
    CancelTooEarly = 19,
    AlreadyBid = 20,
    AlreadyRevealed = 21,
    TooManyBidders = 22,
    EmptyCommitment = 23,
    NonCanonicalField = 24,
    CommitmentMismatch = 25,
    InvalidReveal = 26,
    NothingToClaim = 27,
    Overflow = 28,
    AlreadyInitialized = 29,
    NotInitialized = 30,
    Unauthorized = 31,
    AccountAlreadyInUse = 32,
    InvalidCaps = 33,
    PerCallCapExceeded = 34,
    DailyCapExceeded = 35,
    InvalidNonce = 36,
    InvalidKey = 37,
    PqPolicyMismatch = 38,
    BalanceDeltaMismatch = 39,
    InvalidAccountData = 40,
    MissingAccount = 41,
    InvalidSystemProgram = 42,
    NotSettled = 43,
    InsufficientFunds = 44,
    CreatorSelfBidForbidden = 45,
    CliffNotReached = 46,
    InvalidCliff = 47,
    EpochCapExceeded = 48,
    FairLaunchShareTooLow = 49,
    InvalidEpochDuration = 50,
    MintAuthorityNotRevoked = 51,
    CliffTooShort = 52,
}

impl From<Error> for u32 {
    fn from(e: Error) -> u32 {
        e as u32
    }
}
