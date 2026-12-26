//! On-chain SBF entrypoint. Loads accounts, runs the shared `processor`, creates any
//! requested PDAs (handling lamport pre-funding griefing), performs SPL Token CPIs, and
//! verifies exact token balance deltas.

use solana_program::{
    account_info::AccountInfo,
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction as SolInstruction},
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, sysvar::Sysvar,
    clock::Clock,
};

use crate::error::Error;
use crate::processor::{process, verify_deltas, AccountData, TransferAuth, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID};

entrypoint!(process_instruction);

impl From<Error> for ProgramError {
    fn from(e: Error) -> Self {
        ProgramError::Custom(e as u32)
    }
}

fn to_program_error(e: Error) -> ProgramError {
    ProgramError::Custom(e as u32)
}

pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let mut loaded: Vec<AccountData> = Vec::with_capacity(accounts.len());
    for a in accounts {
        loaded.push(AccountData {
            key: a.key.to_bytes(),
            owner: a.owner.to_bytes(),
            is_signer: a.is_signer,
            is_writable: a.is_writable,
            lamports: a.lamports(),
            // Skip copying bytecode for executable accounts (e.g., 105KB Associated Token Program)
            // to avoid exhausting Solana's SBF heap; processor only inspects executable keys.
            data: if a.executable { Vec::new() } else { a.try_borrow_data()?.to_vec() },
        });
    }
    let now = Clock::get()?.unix_timestamp;
    let out = process(&program_id.to_bytes(), &mut loaded, data, now).map_err(to_program_error)?;

    let find = |k: &[u8; 32]| -> Result<&AccountInfo, ProgramError> {
        accounts.iter().find(|a| a.key.to_bytes() == *k).ok_or(ProgramError::NotEnoughAccountKeys)
    };

    let rent = Rent::get()?;
    for c in &out.creates {
        let target = find(&c.address)?;
        let payer = &accounts[c.payer_index];
        if !payer.is_signer {
            return Err(ProgramError::MissingRequiredSignature);
        }
        let owner = if c.token_account_for.is_some() {
            Pubkey::new_from_array(TOKEN_PROGRAM_ID)
        } else {
            *program_id
        };
        let space = if c.token_account_for.is_some() { 165 } else { c.space as u64 };
        let needed = rent.minimum_balance(space as usize);
        let mut seeds: Vec<Vec<u8>> = c.seeds.clone();
        seeds.push(vec![c.bump]);
        let seed_refs: Vec<&[u8]> = seeds.iter().map(|s| s.as_slice()).collect();
        let signer: &[&[&[u8]]] = &[&seed_refs];
        let existing = target.lamports();
        if existing == 0 {
            invoke_signed(
                &system_instruction::create_account(payer.key, target.key, needed, space, &owner),
                &[payer.clone(), target.clone()],
                signer,
            )?;
        } else {
            // Pre-funded PDA: top up, allocate and assign with PDA signatures.
            if existing < needed {
                invoke(
                    &system_instruction::transfer(payer.key, target.key, needed - existing),
                    &[payer.clone(), target.clone()],
                )?;
            }
            invoke_signed(
                &system_instruction::allocate(target.key, space),
                &[target.clone()],
                signer,
            )?;
            invoke_signed(
                &system_instruction::assign(target.key, &owner),
                &[target.clone()],
                signer,
            )?;
        }
        if let Some((mint, token_owner)) = c.token_account_for {
            let mint_ai = find(&mint)?;
            let token_program = find(&TOKEN_PROGRAM_ID)?;
            let mut ix_data = vec![18u8];
            ix_data.extend_from_slice(&token_owner);
            invoke(
                &SolInstruction {
                    program_id: token_program.key.clone(),
                    accounts: vec![AccountMeta::new(*target.key, false), AccountMeta::new_readonly(*mint_ai.key, false)],
                    data: ix_data,
                },
                &[target.clone(), mint_ai.clone(), token_program.clone()],
            )?;
        }
    }

    // Write program state back (only for accounts owned by this program after creates).
    for (i, l) in loaded.iter().enumerate() {
        let a = &accounts[i];
        if !a.executable && a.owner == program_id && a.is_writable {
            let created_token = out.creates.iter().any(|c| c.address == l.key && c.token_account_for.is_some());
            if !created_token {
                let mut d = a.try_borrow_mut_data()?;
                if d.len() != l.data.len() {
                    return Err(ProgramError::AccountDataTooSmall);
                }
                d.copy_from_slice(&l.data);
            }
        }
    }

    // Token transfers with exact delta verification.
    let token_program = Pubkey::new_from_array(TOKEN_PROGRAM_ID);
    for t in &out.transfers {
        let src = find(&t.source)?;
        let dst = find(&t.destination)?;
        let before_src = token_amount(src)?;
        let before_dst = token_amount(dst)?;
        let mut ix_data = vec![3u8];
        ix_data.extend_from_slice(&t.amount.to_le_bytes());
        match &t.authority {
            TransferAuth::OwnerSigner(o) => {
                let auth = find(o)?;
                invoke(
                    &SolInstruction {
                        program_id: token_program,
                        accounts: vec![
                            AccountMeta::new(*src.key, false),
                            AccountMeta::new(*dst.key, false),
                            AccountMeta::new_readonly(*auth.key, true),
                        ],
                        data: ix_data,
                    },
                    &[src.clone(), dst.clone(), auth.clone()],
                )?;
            }
            TransferAuth::Pda { seeds, bump } => {
                let b = [*bump];
                let mut refs: Vec<&[u8]> = seeds.iter().map(|s| s.as_slice()).collect();
                refs.push(&b);
                let authority = Pubkey::create_program_address(&refs, program_id)
                    .map_err(|_| ProgramError::InvalidSeeds)?;
                invoke_signed(
                    &SolInstruction {
                        program_id: token_program,
                        accounts: vec![
                            AccountMeta::new(*src.key, false),
                            AccountMeta::new(*dst.key, false),
                            AccountMeta::new_readonly(authority, true),
                        ],
                        data: ix_data,
                    },
                    &[src.clone(), dst.clone(), find(&authority.to_bytes())?.clone()],
                    &[&refs],
                )?;
            }
        }
        let after = [(t.source, token_amount(src)?), (t.destination, token_amount(dst)?)];
        let before = [(t.source, before_src), (t.destination, before_dst)];
        verify_deltas(&before, &after, std::slice::from_ref(t)).map_err(to_program_error)?;
    }

    // SystemProgram lamport transfers (e.g., funding keyless lp_authority PDA for Raydium rent + pool creation fee).
    for lt in &out.lamport_transfers {
        let from = find(&lt.from)?;
        let to = find(&lt.to)?;
        if !from.is_signer {
            return Err(ProgramError::MissingRequiredSignature);
        }
        let sys = find(&SYSTEM_PROGRAM_ID)?;
        invoke(
            &system_instruction::transfer(from.key, to.key, lt.amount),
            &[from.clone(), to.clone(), sys.clone()],
        )?;
    }

    // External CPIs (e.g., pinned Raydium CPMM initialize signed by keyless lp_authority PDA).
    for cpi in &out.external_cpis {
        let target_pid = Pubkey::new_from_array(cpi.program_id);
        let metas: Vec<AccountMeta> = cpi
            .accounts
            .iter()
            .map(|m| {
                let k = Pubkey::new_from_array(m.key);
                if m.is_writable {
                    AccountMeta::new(k, m.is_signer)
                } else {
                    AccountMeta::new_readonly(k, m.is_signer)
                }
            })
            .collect();
        let mut infos: Vec<AccountInfo> = Vec::with_capacity(cpi.accounts.len() + 1);
        for m in &cpi.accounts {
            infos.push(find(&m.key)?.clone());
        }
        infos.push(find(&cpi.program_id)?.clone());
        let b = [cpi.signer_bump];
        let mut seed_refs: Vec<&[u8]> = cpi.signer_seeds.iter().map(|s| s.as_slice()).collect();
        seed_refs.push(&b);
        invoke_signed(
            &SolInstruction {
                program_id: target_pid,
                accounts: metas,
                data: cpi.data.clone(),
            },
            &infos,
            &[&seed_refs],
        )?;
    }
    Ok(())
}

fn token_amount(a: &AccountInfo) -> Result<u64, ProgramError> {
    if a.owner.to_bytes() != TOKEN_PROGRAM_ID {
        return Err(ProgramError::IllegalOwner);
    }
    let d = a.try_borrow_data()?;
    if d.len() != 165 {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[64..72]);
    Ok(u64::from_le_bytes(b))
}
