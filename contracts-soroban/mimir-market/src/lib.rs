#![no_std]
//! Mimir market — oracle-settled prediction market on Soroban.
//!
//! Port of `contracts/MimirV2.sol`. Stakes are held in a USDC Stellar Asset
//! Contract; fees are charged on PROFIT only, snapshotted per claim, and any
//! policy change is timelocked under a hard constant cap. Oracle
//! rotation is likewise timelocked so settlement authority cannot move silently.
//!
//! Deliberate deviations from the Solidity original are marked
//! `DEVIATION FROM SOLIDITY` at the point they occur.

mod admin;
mod claim_history;
mod claims;
pub mod contract;
mod escrow;
mod fees;
pub mod events;
mod resolve;
mod storage;
mod types;
mod util;
/// Offline, chain-free check of a recorded settlement (#805).
pub mod settlement_verifier;

pub use contract::{MimirMarket, MimirMarketClient};
pub use types::*;

#[cfg(test)]
mod test_challenge_lock;
#[cfg(test)]
mod test_common;
#[cfg(test)]
mod test_decimals;
#[cfg(test)]
mod test_dust_isolation;
#[cfg(test)]
mod test_fee_rounding;
#[cfg(test)]
mod test_fees;
#[cfg(test)]
mod test_fee_recipient_transition;
#[cfg(test)]
mod test_lifecycle;
#[cfg(test)]
mod test_pagination;
#[cfg(test)]
mod test_settlement;
#[cfg(test)]
mod test_verdict;
#[cfg(test)]
mod test_migration_fixtures;
#[cfg(test)]
mod test_preflight;
#[cfg(test)]
mod test_batch_read;
#[cfg(test)]
mod test_batch_get_claims;
#[cfg(test)]
mod test_rematch_status;
#[cfg(test)]
mod test_oracle_timelock;
#[cfg(test)]
mod test_budgets;
#[cfg(test)]
mod test_resolution_expiration_policy;
#[cfg(test)]
mod test_fee_policy_compat;
#[cfg(test)]
mod test_creator_index;
#[cfg(test)]
mod test_payout_preview_completeness;
#[cfg(test)]
mod test_statement;
#[cfg(test)]
mod test_settlement_verifier;
#[cfg(test)]
mod test_claim_history;
#[cfg(test)]
mod test_fee_liabilities;
#[cfg(test)]
mod test_rounding_policy;
