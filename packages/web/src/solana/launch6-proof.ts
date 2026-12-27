// SPDX-License-Identifier: Apache-2.0
/**
 * Recorded Solana Devnet proofs for Launch #6 (V3 atomic fair launch + Raydium CPMM Auto-LP)
 * and the Auction #4 clear transaction. Values were finalized with err = null on 2026-12-27.
 */

export const AUCTION4_CLEAR_PROOF = {
  id: 4,
  status: "cleared",
  auctionPda: "9ccGiwEZgH93atBsW4BGpv7MJYB3aY39hENWYrvR1CwW",
  clearTx: "2MGXb9mrwJ9KCqbV2PQsZ7tBb9FfjT7P1dgi72FcDJzF6j3E8sGfN2tNHP6zfPQHeZgFrZ7mvJZWR1nQuww1qSpV",
} as const;

export const LAUNCH6_AUTO_LP_PROOF = {
  id: 6,
  status: "cleared",
  layout: "V3",
  layoutBytes: 2245,
  lpQuoteBps: 5000,
  raisedUsdc: "1",
  soldTokens: "600,000",
  mintSupply: "1,000,000",
  mintDecimals: 6,
  treasuryLockedTokens: "200,000",
  lpReserveTokens: "200,000",
  lpReserveUsdc: "0.5",
  auctionPda: "3xeMGcaCsR9L9CS7UppWLnaNYb46XZwdNe6YkpUcu2gb",
  launchMint: "2cw3em6e26M8QN294Hrh9CVBT2vWJMggwpAoyQKJMaH7",
  treasuryPda: "5haoF2UFAtt2m2dQ9bDQtZFGDXXUyP2SkY9kJ4JijXYd",
  treasuryVault: "HBMr7en4cGzawDWyr4Y8DFQJkTcSKZpmcVKiSL8wyX7L",
  lpReservePda: "8ME4rmMpJaXKhJzxfSJAkxghy73hkrxn5NnUPjx7R6Pd",
  raydiumPool: "H96QYif5mrWiPN7MPWRFUpHQFdVrmH8UNUs6qZuCvhWm",
  raydiumProgram: "CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW",
  lpMint: "8gf2sWVUNPq4vL5U91ANrUte5Sez1z2quVR19sq9wUL8",
  poolTokenVault: "5nyMwMrVUGED14LbiCqGhi1FYHSHC5K9ZvBRTHjs4FG6",
  poolUsdcVault: "3p5Ez97oN9pzWcqs6zieS1Kh86YoHoMEXefTrScPWJua",
  createAndLockMintTx: "A1HM5ZJaRhYpx1ypTKUxQdBZi4grpJcrwN7Luook9UqsvR7j9ZPCaNcw2gyP5ZDHBAtvm7MH1gj6xYGF55SCTGo",
  createFairLaunchAtomicWithLpTx: "VrwQQzn43CNR39caP6xF2P4MoyCJmdsppsz41zEeipeyVGuMAu28HhHrvAhwvyQCYkZq4Pheq9Zg2oG1D5Xx7KY",
  commitBidTx: "NzThEMqcwTr1F54w5QtQKKkdj1hkmvrvwKP8yK922rhoUozq39ijvpAa1vptS1RY7Up3Rab7XT5ytAtqorBh4or",
  revealBidTx: "2mrRTfyvEgigCPYX279eeeFW78JxcEGF89UR7ELG76bEUtd4mq6oB8RUhzKFuGm1ppWwJt3K8wbncQ3FmhCehsCK",
  clearAuctionTx: "5GEWtED4nFmAcAEtNmCiPD8t4rr7gLkD88eWSckM7ZFZjcBs8WjwJVp46Gvj5VSGHThsiZPfcA6A5DpE71MhdVLj",
  seedRaydiumCpmmLpTx: "5257HuGaePJ4t6H3Bjn5jabfNHWF8gQe4MdHw5e5TMv4yAtrFYasKuopeZycypKVS6xNBb6JzTFGRfwHnaz3S6T5",
} as const;

export function explorerAccountUrl(address: string): string {
  return "https://explorer.solana.com/address/" + address + "?cluster=devnet";
}

export function explorerTxUrl(signature: string): string {
  return "https://explorer.solana.com/tx/" + signature + "?cluster=devnet";
}
