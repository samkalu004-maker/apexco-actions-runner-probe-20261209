use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::{invoke, set_return_data},
};
use anchor_spl::token::{self, CloseAccount, Mint, SyncNative, Token, TokenAccount};

#[cfg(feature = "devnet")]
pub const RAYDIUM_CPMM_PROGRAM_ID: Pubkey = Pubkey::new_from_array([
    0xb8, 0x98, 0x99, 0x79, 0x2d, 0xca, 0x52, 0x34, 0x79, 0x6f, 0xe7, 0x74, 0x62, 0xb0, 0x31, 0xdf,
    0x46, 0x3f, 0x5f, 0xfe, 0xae, 0x36, 0x7c, 0x5c, 0x0f, 0xfb, 0x24, 0x6e, 0x1c, 0xb7, 0xce, 0x0c,
]);
#[cfg(not(feature = "devnet"))]
pub const RAYDIUM_CPMM_PROGRAM_ID: Pubkey = Pubkey::new_from_array([
    0xa9, 0x2a, 0x5a, 0x8b, 0x4f, 0x29, 0x59, 0x52, 0x84, 0x25, 0x50, 0xaa, 0x93, 0xfd, 0x5b, 0x95,
    0xb5, 0xac, 0xe6, 0xa8, 0xeb, 0x92, 0x0c, 0x93, 0x94, 0x2e, 0x43, 0x69, 0x0c, 0x20, 0xec, 0x73,
]);

pub const RAYDIUM_AUTH_SEED: &str = "vault_and_lp_mint_auth_seed";

pub const CPMM_POOL_STATE_DISCRIMINATOR: [u8; 8] = [247, 237, 227, 245, 215, 195, 222, 70];
pub const CPMM_POOL_STATE_LEN: usize = 637;

#[derive(Clone, Copy)]
struct CpmmPoolStateView {
    amm_config: Pubkey,
    token_0_vault: Pubkey,
    token_1_vault: Pubkey,
    token_0_mint: Pubkey,
    token_1_mint: Pubkey,
    token_0_program: Pubkey,
    token_1_program: Pubkey,
    observation_key: Pubkey,
    auth_bump: u8,
    status: u8,
}

fn read_cpmm_pubkey(data: &[u8], start: usize) -> Result<Pubkey> {
    let end = start
        .checked_add(32)
        .ok_or_else(|| error!(GuardError::InvalidCpmmAccount))?;
    let bytes: [u8; 32] = data
        .get(start..end)
        .ok_or_else(|| error!(GuardError::InvalidCpmmAccount))?
        .try_into()
        .map_err(|_| error!(GuardError::InvalidCpmmAccount))?;
    Ok(Pubkey::new_from_array(bytes))
}

fn decode_cpmm_pool_state(data: &[u8]) -> Result<CpmmPoolStateView> {
    require!(
        data.len() == CPMM_POOL_STATE_LEN,
        GuardError::InvalidCpmmAccount
    );
    require!(
        data.get(0..8) == Some(&CPMM_POOL_STATE_DISCRIMINATOR),
        GuardError::InvalidCpmmAccount
    );
    Ok(CpmmPoolStateView {
        amm_config: read_cpmm_pubkey(data, 8)?,
        token_0_vault: read_cpmm_pubkey(data, 72)?,
        token_1_vault: read_cpmm_pubkey(data, 104)?,
        token_0_mint: read_cpmm_pubkey(data, 168)?,
        token_1_mint: read_cpmm_pubkey(data, 200)?,
        token_0_program: read_cpmm_pubkey(data, 232)?,
        token_1_program: read_cpmm_pubkey(data, 264)?,
        observation_key: read_cpmm_pubkey(data, 296)?,
        auth_bump: data[328],
        status: data[329],
    })
}

fn derive_cpmm_pool_address(
    amm_config: &Pubkey,
    token_0_mint: &Pubkey,
    token_1_mint: &Pubkey,
) -> Pubkey {
    Pubkey::find_program_address(
        &[
            b"pool",
            amm_config.as_ref(),
            token_0_mint.as_ref(),
            token_1_mint.as_ref(),
        ],
        &RAYDIUM_CPMM_PROGRAM_ID,
    )
    .0
}

fn validate_cpmm_pool<'info>(
    pool: &AccountInfo<'info>,
    config: &AccountInfo<'info>,
    observation: &AccountInfo<'info>,
    input_vault: &AccountInfo<'info>,
    output_vault: &AccountInfo<'info>,
    input_mint: &Pubkey,
    output_mint: &Pubkey,
    input_token_program: &Pubkey,
    output_token_program: &Pubkey,
    authority: &AccountInfo<'info>,
) -> Result<()> {
    require_keys_eq!(
        *pool.owner,
        RAYDIUM_CPMM_PROGRAM_ID,
        GuardError::InvalidCpmmAccount
    );
    let data = pool.try_borrow_data()?;
    let state = decode_cpmm_pool_state(&data)?;
    require_keys_eq!(
        state.amm_config,
        config.key(),
        GuardError::InvalidCpmmAccount
    );
    require_keys_eq!(
        pool.key(),
        derive_cpmm_pool_address(&state.amm_config, &state.token_0_mint, &state.token_1_mint),
        GuardError::InvalidCpmmAccount
    );
    require_keys_eq!(
        state.observation_key,
        observation.key(),
        GuardError::InvalidCpmmAccount
    );

    let direction_matches = (input_mint == &state.token_0_mint
        && output_mint == &state.token_1_mint
        && input_vault.key() == state.token_0_vault
        && output_vault.key() == state.token_1_vault)
        || (input_mint == &state.token_1_mint
            && output_mint == &state.token_0_mint
            && input_vault.key() == state.token_1_vault
            && output_vault.key() == state.token_0_vault);
    require!(direction_matches, GuardError::InvalidCpmmAccount);

    let token_programs_match = if input_mint == &state.token_0_mint {
        input_token_program == &state.token_0_program
            && output_token_program == &state.token_1_program
    } else {
        input_token_program == &state.token_1_program
            && output_token_program == &state.token_0_program
    };
    require!(token_programs_match, GuardError::InvalidCpmmAccount);
    require!(
        state.token_0_program == anchor_spl::token::ID
            && state.token_1_program == anchor_spl::token::ID,
        GuardError::InvalidCpmmAccount
    );
    require!(state.status & 0b100 == 0, GuardError::InvalidCpmmAccount);

    let (expected_authority, expected_bump) =
        Pubkey::find_program_address(&[RAYDIUM_AUTH_SEED.as_bytes()], &RAYDIUM_CPMM_PROGRAM_ID);
    require_keys_eq!(
        authority.key(),
        expected_authority,
        GuardError::InvalidCpmmAccount
    );
    require!(
        state.auth_bump == expected_bump,
        GuardError::InvalidCpmmAccount
    );
    Ok(())
}

pub const ORCA_WHIRLPOOL_PROGRAM_ID: Pubkey =
    pubkey!("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
pub const ORCA_WHIRLPOOL_DISCRIMINATOR: [u8; 8] = [63, 149, 209, 12, 225, 128, 99, 9];
// Orca Oracle layout verified against orca-so/whirlpools state/oracle.rs.
// 8-byte discriminator + Whirlpool pubkey + timestamp + adaptive constants/variables + reserved.
pub const ORCA_ORACLE_DISCRIMINATOR: [u8; 8] = [0x8b, 0xc2, 0x83, 0xb3, 0x8c, 0xb3, 0xe5, 0xf4];
pub const ORCA_ORACLE_LEN: usize = 8 + 32 + 8 + 34 + 44 + 128;
pub const ORCA_TICK_ARRAY_DISCRIMINATOR: [u8; 8] = [69, 97, 189, 190, 110, 7, 66, 187];
// Legacy fixed TickArray: discriminator + start index + 88 * 113-byte ticks + Whirlpool pubkey.
// DynamicTickArray uses a different discriminator and is intentionally unsupported here.
pub const ORCA_TICK_ARRAY_WHIRLPOOL_OFFSET: usize = 8 + 4 + (88 * 113);
pub const ORCA_TICK_ARRAY_LEN: usize = ORCA_TICK_ARRAY_WHIRLPOOL_OFFSET + 32;
pub struct OrcaWhirlpool;
impl Id for OrcaWhirlpool {
    fn id() -> Pubkey {
        ORCA_WHIRLPOOL_PROGRAM_ID
    }
}

fn validate_orca_pool(
    pool: &AccountInfo,
    token_mint_a: &Pubkey,
    token_mint_b: &Pubkey,
    vault_a: &AccountInfo,
    vault_b: &AccountInfo,
    oracle: &AccountInfo,
) -> Result<(u16, i32)> {
    require_keys_eq!(
        *pool.owner,
        ORCA_WHIRLPOOL_PROGRAM_ID,
        GuardError::InvalidOrcaAccount
    );
    let data = pool.try_borrow_data()?;
    require!(
        data.len() == 653 && data.get(0..8) == Some(&ORCA_WHIRLPOOL_DISCRIMINATOR),
        GuardError::InvalidOrcaAccount
    );
    let stored_bump = *data
        .get(40)
        .ok_or_else(|| error!(GuardError::InvalidOrcaAccount))?;
    let fee_tier_index_seed: [u8; 2] = data
        .get(43..45)
        .ok_or_else(|| error!(GuardError::InvalidOrcaAccount))?
        .try_into()
        .map_err(|_| error!(GuardError::InvalidOrcaAccount))?;
    let whirlpools_config = read_pubkey(&data, 8)?;
    let mint_a = read_pubkey(&data, 101)?;
    let mint_b = read_pubkey(&data, 181)?;
    let (expected_pool, expected_bump) = Pubkey::find_program_address(
        &[
            b"whirlpool",
            whirlpools_config.as_ref(),
            mint_a.as_ref(),
            mint_b.as_ref(),
            &fee_tier_index_seed,
        ],
        &ORCA_WHIRLPOOL_PROGRAM_ID,
    );
    require_keys_eq!(pool.key(), expected_pool, GuardError::InvalidOrcaAccount);
    require!(stored_bump == expected_bump, GuardError::InvalidOrcaAccount);
    let spacing = u16::from_le_bytes(
        data.get(41..43)
            .ok_or_else(|| error!(GuardError::InvalidOrcaAccount))?
            .try_into()
            .map_err(|_| error!(GuardError::InvalidOrcaAccount))?,
    );
    let tick = i32::from_le_bytes(
        data.get(81..85)
            .ok_or_else(|| error!(GuardError::InvalidOrcaAccount))?
            .try_into()
            .map_err(|_| error!(GuardError::InvalidOrcaAccount))?,
    );
    require!(spacing > 0, GuardError::InvalidOrcaAccount);
    require_keys_eq!(mint_a, *token_mint_a, GuardError::InvalidOrcaAccount);
    require_keys_eq!(
        read_pubkey(&data, 133)?,
        vault_a.key(),
        GuardError::InvalidOrcaAccount
    );
    require_keys_eq!(mint_b, *token_mint_b, GuardError::InvalidOrcaAccount);
    require_keys_eq!(
        read_pubkey(&data, 213)?,
        vault_b.key(),
        GuardError::InvalidOrcaAccount
    );
    let expected_oracle = Pubkey::find_program_address(
        &[b"oracle", pool.key().as_ref()],
        &ORCA_WHIRLPOOL_PROGRAM_ID,
    )
    .0;
    require_keys_eq!(
        oracle.key(),
        expected_oracle,
        GuardError::InvalidOrcaAccount
    );
    if oracle.owner != &anchor_lang::solana_program::system_program::ID || !oracle.data_is_empty() {
        require_keys_eq!(
            *oracle.owner,
            ORCA_WHIRLPOOL_PROGRAM_ID,
            GuardError::InvalidOrcaAccount
        );
        let oracle_data = oracle.try_borrow_data()?;
        require!(
            oracle_data.len() >= ORCA_ORACLE_LEN,
            GuardError::InvalidOrcaAccount
        );
        require!(
            oracle_data.get(0..8) == Some(&ORCA_ORACLE_DISCRIMINATOR),
            GuardError::InvalidOrcaAccount
        );
        require_keys_eq!(
            read_pubkey(&oracle_data, 8)?,
            pool.key(),
            GuardError::InvalidOrcaAccount
        );
    }
    Ok((spacing, tick))
}

fn validate_orca_tick_array(
    pool: &AccountInfo,
    tick_array: &AccountInfo,
    expected_start: i32,
) -> Result<()> {
    require!(tick_array.is_writable, GuardError::InvalidOrcaTickArray);
    require_keys_eq!(
        *tick_array.owner,
        ORCA_WHIRLPOOL_PROGRAM_ID,
        GuardError::InvalidOrcaTickArray
    );
    let data = tick_array.try_borrow_data()?;
    require!(
        data.len() == ORCA_TICK_ARRAY_LEN && data.get(0..8) == Some(&ORCA_TICK_ARRAY_DISCRIMINATOR),
        GuardError::InvalidOrcaTickArray
    );
    let start = i32::from_le_bytes(
        data.get(8..12)
            .ok_or_else(|| error!(GuardError::InvalidOrcaTickArray))?
            .try_into()
            .map_err(|_| error!(GuardError::InvalidOrcaTickArray))?,
    );
    require!(start == expected_start, GuardError::InvalidOrcaTickArray);
    require_keys_eq!(
        read_pubkey(&data, ORCA_TICK_ARRAY_WHIRLPOOL_OFFSET)?,
        pool.key(),
        GuardError::InvalidOrcaTickArray
    );
    let start_string = start.to_string();
    let expected = Pubkey::find_program_address(
        &[b"tick_array", pool.key().as_ref(), start_string.as_bytes()],
        &ORCA_WHIRLPOOL_PROGRAM_ID,
    )
    .0;
    require_keys_eq!(tick_array.key(), expected, GuardError::InvalidOrcaTickArray);
    Ok(())
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum MixedRouteOrder {
    MeteoraThenOrca,
    OrcaThenMeteora,
}

fn invoke_meteora_leg<'info>(
    user: &AccountInfo<'info>,
    lb_pair: &AccountInfo<'info>,
    bitmap: Option<&AccountInfo<'info>>,
    reserve_x: &AccountInfo<'info>,
    reserve_y: &AccountInfo<'info>,
    user_in: &AccountInfo<'info>,
    user_out: &AccountInfo<'info>,
    token_x_mint: &AccountInfo<'info>,
    token_y_mint: &AccountInfo<'info>,
    oracle: &AccountInfo<'info>,
    token_x_program: &AccountInfo<'info>,
    token_y_program: &AccountInfo<'info>,
    event_authority: &AccountInfo<'info>,
    program: &AccountInfo<'info>,
    bin_arrays: &[AccountInfo<'info>],
    amount_in: u64,
    minimum_amount_out: u64,
) -> Result<()> {
    let bitmap_meta = bitmap
        .map(|account| AccountMeta::new(account.key(), false))
        .unwrap_or_else(|| AccountMeta::new_readonly(program.key(), false));
    let mut metas = vec![
        AccountMeta::new(lb_pair.key(), false),
        bitmap_meta,
        AccountMeta::new(reserve_x.key(), false),
        AccountMeta::new(reserve_y.key(), false),
        AccountMeta::new(user_in.key(), false),
        AccountMeta::new(user_out.key(), false),
        AccountMeta::new_readonly(token_x_mint.key(), false),
        AccountMeta::new_readonly(token_y_mint.key(), false),
        AccountMeta::new(oracle.key(), false),
        AccountMeta::new_readonly(program.key(), false),
        AccountMeta::new_readonly(user.key(), true),
        AccountMeta::new_readonly(token_x_program.key(), false),
        AccountMeta::new_readonly(token_y_program.key(), false),
        AccountMeta::new_readonly(event_authority.key(), false),
        AccountMeta::new_readonly(program.key(), false),
    ];
    for array in bin_arrays {
        metas.push(AccountMeta::new(array.key(), false));
    }
    let mut data = Vec::with_capacity(24);
    data.extend_from_slice(&[248, 198, 158, 145, 225, 117, 135, 200]);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&minimum_amount_out.to_le_bytes());
    let instruction = Instruction {
        program_id: METEORA_DLMM_PROGRAM_ID,
        accounts: metas,
        data,
    };
    let mut infos = vec![
        lb_pair.clone(),
        bitmap.cloned().unwrap_or_else(|| program.clone()),
        reserve_x.clone(),
        reserve_y.clone(),
        user_in.clone(),
        user_out.clone(),
        token_x_mint.clone(),
        token_y_mint.clone(),
        oracle.clone(),
        program.clone(),
        user.clone(),
        token_x_program.clone(),
        token_y_program.clone(),
        event_authority.clone(),
        program.clone(),
    ];
    infos.extend(bin_arrays.iter().cloned());
    invoke(&instruction, &infos)?;
    Ok(())
}

fn invoke_orca_leg<'info>(
    token_program: &AccountInfo<'info>,
    user: &AccountInfo<'info>,
    whirlpool: &AccountInfo<'info>,
    user_a: &AccountInfo<'info>,
    vault_a: &AccountInfo<'info>,
    user_b: &AccountInfo<'info>,
    vault_b: &AccountInfo<'info>,
    tick_arrays: [&AccountInfo<'info>; 3],
    oracle: &AccountInfo<'info>,
    program: &AccountInfo<'info>,
    amount_in: u64,
    minimum_amount_out: u64,
    sqrt_price_limit: u128,
    a_to_b: bool,
) -> Result<()> {
    let mut data = Vec::with_capacity(34);
    data.extend_from_slice(&[248, 198, 158, 145, 225, 117, 135, 200]);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&minimum_amount_out.to_le_bytes());
    data.extend_from_slice(&sqrt_price_limit.to_le_bytes());
    data.push(1);
    data.push(u8::from(a_to_b));
    let instruction = Instruction {
        program_id: ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new_readonly(token_program.key(), false),
            AccountMeta::new_readonly(user.key(), true),
            AccountMeta::new(whirlpool.key(), false),
            AccountMeta::new(user_a.key(), false),
            AccountMeta::new(vault_a.key(), false),
            AccountMeta::new(user_b.key(), false),
            AccountMeta::new(vault_b.key(), false),
            AccountMeta::new(tick_arrays[0].key(), false),
            AccountMeta::new(tick_arrays[1].key(), false),
            AccountMeta::new(tick_arrays[2].key(), false),
            AccountMeta::new(oracle.key(), false),
        ],
        data,
    };
    let infos = [
        token_program.clone(),
        user.clone(),
        whirlpool.clone(),
        user_a.clone(),
        vault_a.clone(),
        user_b.clone(),
        vault_b.clone(),
        tick_arrays[0].clone(),
        tick_arrays[1].clone(),
        tick_arrays[2].clone(),
        oracle.clone(),
        program.clone(),
    ];
    invoke(&instruction, &infos)?;
    Ok(())
}

pub const METEORA_DLMM_PROGRAM_ID: Pubkey = pubkey!("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
pub const METEORA_LB_PAIR_DISCRIMINATOR: [u8; 8] = [33, 11, 49, 98, 181, 101, 177, 13];
pub const METEORA_BIN_ARRAY_DISCRIMINATOR: [u8; 8] = [92, 142, 92, 220, 5, 148, 70, 181];
pub const METEORA_BITMAP_DISCRIMINATOR: [u8; 8] = [80, 111, 124, 113, 55, 237, 18, 5];
pub const METEORA_ORACLE_DISCRIMINATOR: [u8; 8] = [139, 194, 131, 179, 140, 179, 229, 244];
pub const METEORA_BIN_ARRAY_LEN: usize = 10_136;
pub const METEORA_BITMAP_LEN: usize = 1_576;
pub struct MeteoraDlmm;
impl Id for MeteoraDlmm {
    fn id() -> Pubkey {
        METEORA_DLMM_PROGRAM_ID
    }
}

fn validate_meteora_pool(
    pool: &AccountInfo,
    reserve_x: &AccountInfo,
    reserve_y: &AccountInfo,
    oracle: &AccountInfo,
    token_x_mint: &Pubkey,
    token_y_mint: &Pubkey,
    input_mint: &Pubkey,
    output_mint: &Pubkey,
) -> Result<i32> {
    require_keys_eq!(
        *pool.owner,
        METEORA_DLMM_PROGRAM_ID,
        GuardError::InvalidMeteoraAccount
    );
    let data = pool.try_borrow_data()?;
    require!(data.len() >= 904, GuardError::InvalidMeteoraAccount);
    require!(
        data.get(0..8) == Some(&METEORA_LB_PAIR_DISCRIMINATOR),
        GuardError::InvalidMeteoraAccount
    );
    let active = i32::from_le_bytes(
        data.get(76..80)
            .ok_or_else(|| error!(GuardError::InvalidMeteoraAccount))?
            .try_into()
            .map_err(|_| error!(GuardError::InvalidMeteoraAccount))?,
    );
    require!(data[82] == 0, GuardError::MeteoraPoolDisabled);
    require!(
        data[880] == 0 && data[881] == 0,
        GuardError::MeteoraToken2022Unsupported
    );
    require_keys_eq!(
        read_pubkey(&data, 88)?,
        *token_x_mint,
        GuardError::InvalidMeteoraAccount
    );
    require_keys_eq!(
        read_pubkey(&data, 120)?,
        *token_y_mint,
        GuardError::InvalidMeteoraAccount
    );
    require_keys_eq!(
        read_pubkey(&data, 152)?,
        reserve_x.key(),
        GuardError::InvalidMeteoraAccount
    );
    require_keys_eq!(
        read_pubkey(&data, 184)?,
        reserve_y.key(),
        GuardError::InvalidMeteoraAccount
    );
    let expected_reserve_x = Pubkey::find_program_address(
        &[pool.key().as_ref(), token_x_mint.as_ref()],
        &METEORA_DLMM_PROGRAM_ID,
    )
    .0;
    let expected_reserve_y = Pubkey::find_program_address(
        &[pool.key().as_ref(), token_y_mint.as_ref()],
        &METEORA_DLMM_PROGRAM_ID,
    )
    .0;
    require_keys_eq!(
        reserve_x.key(),
        expected_reserve_x,
        GuardError::InvalidMeteoraAccount
    );
    require_keys_eq!(
        reserve_y.key(),
        expected_reserve_y,
        GuardError::InvalidMeteoraAccount
    );
    require_keys_eq!(
        read_pubkey(&data, 552)?,
        oracle.key(),
        GuardError::InvalidMeteoraAccount
    );
    require!(
        (input_mint == token_x_mint && output_mint == token_y_mint)
            || (input_mint == token_y_mint && output_mint == token_x_mint),
        GuardError::InvalidMeteoraAccount
    );
    let expected =
        Pubkey::find_program_address(&[b"oracle", pool.key().as_ref()], &METEORA_DLMM_PROGRAM_ID).0;
    require_keys_eq!(oracle.key(), expected, GuardError::InvalidMeteoraAccount);
    require_keys_eq!(
        *oracle.owner,
        METEORA_DLMM_PROGRAM_ID,
        GuardError::InvalidMeteoraAccount
    );
    let oracle_data = oracle.try_borrow_data()?;
    require!(
        oracle_data.len() >= 32 && oracle_data.get(0..8) == Some(&METEORA_ORACLE_DISCRIMINATOR),
        GuardError::InvalidMeteoraAccount
    );
    Ok(active)
}

fn validate_meteora_bitmap(pool: &AccountInfo, bitmap: &AccountInfo) -> Result<()> {
    require!(bitmap.is_writable, GuardError::InvalidMeteoraBitmap);
    require_keys_eq!(
        *bitmap.owner,
        METEORA_DLMM_PROGRAM_ID,
        GuardError::InvalidMeteoraBitmap
    );
    let data = bitmap.try_borrow_data()?;
    require!(
        data.len() == METEORA_BITMAP_LEN && data.get(0..8) == Some(&METEORA_BITMAP_DISCRIMINATOR),
        GuardError::InvalidMeteoraBitmap
    );
    require_keys_eq!(
        read_pubkey(&data, 8)?,
        pool.key(),
        GuardError::InvalidMeteoraBitmap
    );
    let expected =
        Pubkey::find_program_address(&[b"bitmap", pool.key().as_ref()], &METEORA_DLMM_PROGRAM_ID).0;
    require_keys_eq!(bitmap.key(), expected, GuardError::InvalidMeteoraBitmap);
    Ok(())
}

fn meteora_extension_bit_is_set(data: &[u8], index: i64) -> Result<bool> {
    let (chunk, bit, start) = if index > 0 {
        (index / 512 - 1, index % 512, 40usize)
    } else {
        let n = -(index + 1);
        (n / 512 - 1, n % 512, 808usize)
    };
    require!((0..12).contains(&chunk), GuardError::InvalidMeteoraBitmap);
    let byte = *data
        .get(start + chunk as usize * 64 + bit as usize / 8)
        .ok_or_else(|| error!(GuardError::InvalidMeteoraBitmap))?;
    Ok((byte & (1u8 << (bit % 8))) != 0)
}
fn meteora_bin_array_index_is_in_swap_direction(
    active_index: i64,
    candidate_index: i64,
    swap_for_y: bool,
) -> bool {
    if swap_for_y {
        candidate_index <= active_index
    } else {
        candidate_index >= active_index
    }
}

fn meteora_bin_array_direction_matches(previous: i64, current: i64, swap_for_y: bool) -> bool {
    if swap_for_y {
        current < previous
    } else {
        current > previous
    }
}

fn validate_meteora_bin_arrays(
    pool: &AccountInfo,
    active_id: i32,
    swap_for_y: bool,
    bitmap: Option<&AccountInfo>,
    arrays: &[AccountInfo],
) -> Result<()> {
    require!(
        !arrays.is_empty() && arrays.len() <= 8,
        GuardError::InvalidMeteoraBinArrays
    );
    let active_index = active_id.div_euclid(70) as i64;
    let pool_data = pool.try_borrow_data()?;
    let mut previous: Option<i64> = None;
    for (position, array) in arrays.iter().enumerate() {
        require!(
            array.is_writable && array.data_len() == METEORA_BIN_ARRAY_LEN,
            GuardError::InvalidMeteoraBinArrays
        );
        require_keys_eq!(
            *array.owner,
            METEORA_DLMM_PROGRAM_ID,
            GuardError::InvalidMeteoraBinArrays
        );
        let data = array.try_borrow_data()?;
        require!(
            data.get(0..8) == Some(&METEORA_BIN_ARRAY_DISCRIMINATOR),
            GuardError::InvalidMeteoraBinArrays
        );
        let index = i64::from_le_bytes(
            data.get(8..16)
                .ok_or_else(|| error!(GuardError::InvalidMeteoraBinArrays))?
                .try_into()
                .map_err(|_| error!(GuardError::InvalidMeteoraBinArrays))?,
        );
        require!(
            (-6_656..=6_655).contains(&index),
            GuardError::InvalidMeteoraBinArrays
        );
        require_keys_eq!(
            read_pubkey(&data, 24)?,
            pool.key(),
            GuardError::InvalidMeteoraBinArrays
        );
        let expected = Pubkey::find_program_address(
            &[b"bin_array", pool.key().as_ref(), &index.to_le_bytes()],
            &METEORA_DLMM_PROGRAM_ID,
        )
        .0;
        require_keys_eq!(array.key(), expected, GuardError::InvalidMeteoraBinArrays);
        if position == 0 {
            require!(
                meteora_bin_array_index_is_in_swap_direction(active_index, index, swap_for_y,),
                GuardError::InvalidMeteoraBinArrays
            );
        }
        if let Some(prev) = previous {
            require!(
                meteora_bin_array_direction_matches(prev, index, swap_for_y),
                GuardError::InvalidMeteoraBinArrays
            );
        }
        if (-512..512).contains(&(index as i32)) {
            let bit_index = (index + 512) as usize;
            let byte = *pool_data
                .get(584 + bit_index / 8)
                .ok_or_else(|| error!(GuardError::InvalidMeteoraBinArrays))?;
            require!(
                (byte & (1u8 << (bit_index % 8))) != 0,
                GuardError::InvalidMeteoraBinArrays
            );
        } else {
            let ext = bitmap.ok_or_else(|| error!(GuardError::InvalidMeteoraBitmap))?;
            let ext_data = ext.try_borrow_data()?;
            require!(
                meteora_extension_bit_is_set(&ext_data, index)?,
                GuardError::InvalidMeteoraBitmap
            );
        }
        previous = Some(index);
    }
    Ok(())
}

#[cfg(feature = "devnet")]
pub const RAYDIUM_CLMM_PROGRAM_ID: Pubkey = pubkey!("DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH");
#[cfg(not(feature = "devnet"))]
pub const RAYDIUM_CLMM_PROGRAM_ID: Pubkey = pubkey!("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK");
pub const TOKEN_2022_PROGRAM_ID: Pubkey = pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const MEMO_PROGRAM_ID: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
pub const CLMM_POOL_STATE_DISCRIMINATOR: [u8; 8] = [247, 237, 227, 245, 215, 195, 222, 70];
pub const CLMM_TICK_ARRAY_DISCRIMINATOR: [u8; 8] = [192, 155, 85, 205, 49, 249, 129, 42];
pub const CLMM_BITMAP_DISCRIMINATOR: [u8; 8] = [60, 150, 36, 219, 97, 128, 139, 153];
pub const CLMM_POOL_STATE_LEN: usize = 1_544;
// Offsets from Raydium's packed PoolState layout (after the 8-byte discriminator).
pub const CLMM_POOL_TICK_SPACING_OFFSET: usize = 235;
pub const CLMM_POOL_CURRENT_TICK_OFFSET: usize = 269;
pub const CLMM_POOL_STATUS_OFFSET: usize = 389;
pub const CLMM_POOL_SWAP_DISABLED_MASK: u8 = 1 << 4;
pub const CLMM_SWAP_V2_DISCRIMINATOR: [u8; 8] = [43, 4, 237, 11, 26, 201, 30, 98];

fn raydium_clmm_swap_v2_data(
    amount: u64,
    other_amount_threshold: u64,
    sqrt_price_limit_x64: u128,
    is_base_input: bool,
) -> Vec<u8> {
    let mut data = Vec::with_capacity(41);
    data.extend_from_slice(&CLMM_SWAP_V2_DISCRIMINATOR);
    data.extend_from_slice(&amount.to_le_bytes());
    data.extend_from_slice(&other_amount_threshold.to_le_bytes());
    data.extend_from_slice(&sqrt_price_limit_x64.to_le_bytes());
    data.push(u8::from(is_base_input));
    data
}
pub const CLMM_BITMAP_LEN: usize = 1_832;
pub const CLMM_TICK_ARRAY_LEN: usize = 10_240;
pub const CLMM_MAX_TICK_ARRAYS: usize = 7;

pub struct RaydiumClmm;
impl Id for RaydiumClmm {
    fn id() -> Pubkey {
        RAYDIUM_CLMM_PROGRAM_ID
    }
}

fn read_pubkey(data: &[u8], start: usize) -> Result<Pubkey> {
    let end = start
        .checked_add(32)
        .ok_or_else(|| error!(GuardError::InvalidClmmAccount))?;
    let bytes: [u8; 32] = data
        .get(start..end)
        .ok_or_else(|| error!(GuardError::InvalidClmmAccount))?
        .try_into()
        .map_err(|_| error!(GuardError::InvalidClmmAccount))?;
    Ok(Pubkey::new_from_array(bytes))
}

fn validate_clmm_pool<'info>(
    pool: &AccountInfo<'info>,
    config: &AccountInfo<'info>,
    observation: &AccountInfo<'info>,
    input_vault: &AccountInfo<'info>,
    output_vault: &AccountInfo<'info>,
    input_mint: &Pubkey,
    output_mint: &Pubkey,
) -> Result<bool> {
    require_keys_eq!(
        *pool.owner,
        RAYDIUM_CLMM_PROGRAM_ID,
        GuardError::InvalidClmmAccount
    );
    let data = pool.try_borrow_data()?;
    require!(
        data.len() == CLMM_POOL_STATE_LEN,
        GuardError::InvalidClmmAccount
    );
    require!(
        data.get(0..8) == Some(&CLMM_POOL_STATE_DISCRIMINATOR),
        GuardError::InvalidClmmAccount
    );
    let config_key = read_pubkey(&data, 9)?;
    require_keys_eq!(config_key, config.key(), GuardError::InvalidClmmAccount);
    require!(
        data[CLMM_POOL_STATUS_OFFSET] & CLMM_POOL_SWAP_DISABLED_MASK == 0,
        GuardError::InvalidClmmAccount
    );
    require_keys_eq!(
        read_pubkey(&data, 201)?,
        observation.key(),
        GuardError::InvalidClmmAccount
    );
    let mint_0 = read_pubkey(&data, 73)?;
    let mint_1 = read_pubkey(&data, 105)?;
    let vault_0 = read_pubkey(&data, 137)?;
    let vault_1 = read_pubkey(&data, 169)?;
    let (expected_pool, expected_bump) = Pubkey::find_program_address(
        &[
            b"pool",
            config_key.as_ref(),
            mint_0.as_ref(),
            mint_1.as_ref(),
        ],
        &RAYDIUM_CLMM_PROGRAM_ID,
    );
    require_keys_eq!(pool.key(), expected_pool, GuardError::InvalidClmmAccount);
    require!(data[8] == expected_bump, GuardError::InvalidClmmAccount);
    let direction_matches = (input_mint == &mint_0
        && output_mint == &mint_1
        && input_vault.key() == vault_0
        && output_vault.key() == vault_1)
        || (input_mint == &mint_1
            && output_mint == &mint_0
            && input_vault.key() == vault_1
            && output_vault.key() == vault_0);
    require!(direction_matches, GuardError::InvalidClmmAccount);
    Ok(input_mint == &mint_0)
}

fn validate_clmm_tick_array_order(
    start_ticks: &[i32],
    active_start: i32,
    zero_for_one: bool,
) -> Result<()> {
    require!(!start_ticks.is_empty(), GuardError::InvalidClmmTickArrays);
    let first = start_ticks[0];
    if zero_for_one {
        require!(first <= active_start, GuardError::InvalidClmmTickArrays);
    } else {
        require!(first >= active_start, GuardError::InvalidClmmTickArrays);
    }
    for pair in start_ticks.windows(2) {
        if zero_for_one {
            require!(pair[1] < pair[0], GuardError::InvalidClmmTickArrays);
        } else {
            require!(pair[1] > pair[0], GuardError::InvalidClmmTickArrays);
        }
    }
    Ok(())
}

fn validate_clmm_remaining_account_count(total: usize, has_bitmap: bool) -> Result<usize> {
    require!(
        total > (if has_bitmap { 1 } else { 0 }),
        GuardError::InvalidClmmTickArrays
    );
    require!(
        total <= CLMM_MAX_TICK_ARRAYS + (if has_bitmap { 1 } else { 0 }),
        GuardError::InvalidClmmTickArrays
    );
    let tick_array_count = total - (if has_bitmap { 1 } else { 0 });
    require!(
        tick_array_count > 0 && tick_array_count <= CLMM_MAX_TICK_ARRAYS,
        GuardError::InvalidClmmTickArrays
    );
    Ok(tick_array_count)
}

fn validate_clmm_tick_accounts<'info>(
    pool: &AccountInfo<'info>,
    remaining: &[AccountInfo<'info>],
    zero_for_one: bool,
) -> Result<()> {
    let pool_key = pool.key();
    let pool_data = pool.try_borrow_data()?;
    let spacing_bytes: [u8; 2] = pool_data
        .get(CLMM_POOL_TICK_SPACING_OFFSET..CLMM_POOL_TICK_SPACING_OFFSET + 2)
        .ok_or_else(|| error!(GuardError::InvalidClmmAccount))?
        .try_into()
        .map_err(|_| error!(GuardError::InvalidClmmAccount))?;
    let tick_spacing = u16::from_le_bytes(spacing_bytes);
    require!(tick_spacing > 0, GuardError::InvalidClmmAccount);
    let current_tick_bytes: [u8; 4] = pool_data
        .get(CLMM_POOL_CURRENT_TICK_OFFSET..CLMM_POOL_CURRENT_TICK_OFFSET + 4)
        .ok_or_else(|| error!(GuardError::InvalidClmmAccount))?
        .try_into()
        .map_err(|_| error!(GuardError::InvalidClmmAccount))?;
    let current_tick = i32::from_le_bytes(current_tick_bytes);
    let ticks_per_array = 60i32
        .checked_mul(i32::from(tick_spacing))
        .ok_or_else(|| error!(GuardError::InvalidClmmAccount))?;
    let active_start = current_tick.div_euclid(ticks_per_array) * ticks_per_array;
    drop(pool_data);
    require!(!remaining.is_empty(), GuardError::InvalidClmmTickArrays);
    let mut index = 0usize;
    if remaining[0].data_len() != CLMM_TICK_ARRAY_LEN {
        let bitmap = &remaining[0];
        require!(bitmap.is_writable, GuardError::InvalidClmmTickArrays);
        require_keys_eq!(
            *bitmap.owner,
            RAYDIUM_CLMM_PROGRAM_ID,
            GuardError::InvalidClmmTickArrays
        );
        let data = bitmap.try_borrow_data()?;
        require!(
            data.len() == CLMM_BITMAP_LEN && data.get(0..8) == Some(&CLMM_BITMAP_DISCRIMINATOR),
            GuardError::InvalidClmmTickArrays
        );
        require_keys_eq!(
            read_pubkey(&data, 8)?,
            pool_key,
            GuardError::InvalidClmmTickArrays
        );
        let expected = Pubkey::find_program_address(
            &[b"pool_tick_array_bitmap_extension", pool_key.as_ref()],
            &RAYDIUM_CLMM_PROGRAM_ID,
        )
        .0;
        require_keys_eq!(bitmap.key(), expected, GuardError::InvalidClmmTickArrays);
        index = 1;
    }
    let tick_array_count = validate_clmm_remaining_account_count(remaining.len(), index == 1)?;
    require!(index < remaining.len(), GuardError::InvalidClmmTickArrays);
    let mut start_ticks = Vec::with_capacity(tick_array_count);
    for tick_array in remaining[index..].iter() {
        require!(
            tick_array.is_writable && tick_array.data_len() == CLMM_TICK_ARRAY_LEN,
            GuardError::InvalidClmmTickArrays
        );
        require_keys_eq!(
            *tick_array.owner,
            RAYDIUM_CLMM_PROGRAM_ID,
            GuardError::InvalidClmmTickArrays
        );
        let data = tick_array.try_borrow_data()?;
        require!(
            data.get(0..8) == Some(&CLMM_TICK_ARRAY_DISCRIMINATOR),
            GuardError::InvalidClmmTickArrays
        );
        require_keys_eq!(
            read_pubkey(&data, 8)?,
            pool_key,
            GuardError::InvalidClmmTickArrays
        );
        let start_bytes: [u8; 4] = data
            .get(40..44)
            .ok_or_else(|| error!(GuardError::InvalidClmmTickArrays))?
            .try_into()
            .map_err(|_| error!(GuardError::InvalidClmmTickArrays))?;
        let start_tick = i32::from_le_bytes(start_bytes);
        require!(
            start_tick % ticks_per_array == 0,
            GuardError::InvalidClmmTickArrays
        );
        start_ticks.push(start_tick);
        let expected = Pubkey::find_program_address(
            &[b"tick_array", pool_key.as_ref(), &start_tick.to_be_bytes()],
            &RAYDIUM_CLMM_PROGRAM_ID,
        )
        .0;
        require_keys_eq!(
            tick_array.key(),
            expected,
            GuardError::InvalidClmmTickArrays
        );
    }
    validate_clmm_tick_array_order(&start_ticks, active_start, zero_for_one)?;
    Ok(())
}

// Validate the flattened remaining-account boundary for two independent CLMM legs.
// Each leg has its own optional bitmap extension plus 1..=7 tick arrays.
fn clmm_remaining_group_bounds(
    total: usize,
    first_count: usize,
) -> Result<(usize, usize, usize, usize)> {
    require!(
        first_count > 0 && first_count < total,
        GuardError::InvalidClmmTickArrays
    );
    let second_count = total - first_count;
    require!(
        first_count <= CLMM_MAX_TICK_ARRAYS + 1,
        GuardError::InvalidClmmTickArrays
    );
    require!(
        second_count <= CLMM_MAX_TICK_ARRAYS + 1,
        GuardError::InvalidClmmTickArrays
    );
    Ok((0, first_count, first_count, total))
}

fn invoke_raydium_clmm_swap_v2<'info>(
    payer: &AccountInfo<'info>,
    amm_config: &AccountInfo<'info>,
    pool_state: &AccountInfo<'info>,
    input_token_account: &AccountInfo<'info>,
    output_token_account: &AccountInfo<'info>,
    input_vault: &AccountInfo<'info>,
    output_vault: &AccountInfo<'info>,
    observation_state: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    token_program_2022: &AccountInfo<'info>,
    memo_program: &AccountInfo<'info>,
    input_vault_mint: &AccountInfo<'info>,
    output_vault_mint: &AccountInfo<'info>,
    remaining: &[AccountInfo<'info>],
    clmm_program: &AccountInfo<'info>,
    amount_in: u64,
    minimum_amount_out: u64,
    sqrt_price_limit_x64: u128,
) -> Result<()> {
    let mut metas = vec![
        AccountMeta::new_readonly(payer.key(), true),
        AccountMeta::new_readonly(amm_config.key(), false),
        AccountMeta::new(pool_state.key(), false),
        AccountMeta::new(input_token_account.key(), false),
        AccountMeta::new(output_token_account.key(), false),
        AccountMeta::new(input_vault.key(), false),
        AccountMeta::new(output_vault.key(), false),
        AccountMeta::new(observation_state.key(), false),
        AccountMeta::new_readonly(token_program.key(), false),
        AccountMeta::new_readonly(token_program_2022.key(), false),
        AccountMeta::new_readonly(memo_program.key(), false),
        AccountMeta::new_readonly(input_vault_mint.key(), false),
        AccountMeta::new_readonly(output_vault_mint.key(), false),
    ];
    for account in remaining.iter() {
        metas.push(if account.is_writable {
            AccountMeta::new(account.key(), account.is_signer)
        } else {
            AccountMeta::new_readonly(account.key(), account.is_signer)
        });
    }
    let instruction = Instruction {
        program_id: RAYDIUM_CLMM_PROGRAM_ID,
        accounts: metas,
        data: raydium_clmm_swap_v2_data(amount_in, minimum_amount_out, sqrt_price_limit_x64, true),
    };
    let mut infos = vec![
        payer.clone(),
        amm_config.clone(),
        pool_state.clone(),
        input_token_account.clone(),
        output_token_account.clone(),
        input_vault.clone(),
        output_vault.clone(),
        observation_state.clone(),
        token_program.clone(),
        token_program_2022.clone(),
        memo_program.clone(),
        input_vault_mint.clone(),
        output_vault_mint.clone(),
    ];
    infos.extend(remaining.iter().cloned());
    infos.push(clmm_program.clone());
    invoke(&instruction, &infos)?;
    Ok(())
}

// SOL is the accounting/trading base. DEX CPI uses its canonical WSOL SPL mint.
// The intermediate mint is selected per opportunity and must pass APEXCO's
// off-chain mint, liquidity, pool and sellability checks before instruction creation.
pub const WRAPPED_SOL_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");

pub const PUMP_SWAP_PROGRAM_ID: Pubkey = pubkey!("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
pub const PUMP_FEES_PROGRAM_ID: Pubkey = pubkey!("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
// Instruction discriminators are pinned to docs/PUMPSWAP-ABI-PIN.md.
pub const PUMP_SWAP_BUY_EXACT_QUOTE_IN_V2_DISCRIMINATOR: [u8; 8] =
    [194, 171, 28, 70, 104, 77, 91, 47];
pub const PUMP_SWAP_SELL_V2_DISCRIMINATOR: [u8; 8] = [93, 246, 130, 60, 231, 233, 64, 178];
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Pubkey =
    pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const PUMP_SWAP_POOL_DISCRIMINATOR: [u8; 8] = [241, 154, 109, 4, 17, 177, 109, 188];
pub const PUMP_SWAP_GLOBAL_CONFIG_DISCRIMINATOR: [u8; 8] = [149, 8, 156, 202, 160, 252, 176, 217];
pub const PUMP_FEES_CONFIG_DISCRIMINATOR: [u8; 8] = [143, 52, 146, 187, 219, 123, 76, 155];
pub const PUMP_USER_VOLUME_DISCRIMINATOR: [u8; 8] = [86, 255, 112, 14, 102, 53, 154, 250];
pub const PUMP_SWAP_SIMULATION_RETURN_DISCRIMINATOR: [u8; 8] = *b"APXPSIM1";

pub struct PumpSwap;
impl Id for PumpSwap {
    fn id() -> Pubkey {
        PUMP_SWAP_PROGRAM_ID
    }
}

#[derive(Clone, Copy)]
struct PumpSwapPoolStateView {
    bump: u8,
    index: u16,
    creator: Pubkey,
    base_mint: Pubkey,
    quote_mint: Pubkey,
    base_vault: Pubkey,
    quote_vault: Pubkey,
    virtual_quote_reserves: i128,
    creator_fee_bps: u64,
    cashback_coin: bool,
    holder_reward: bool,
}

fn read_pumpswap_pubkey(data: &[u8], start: usize) -> Result<Pubkey> {
    let end = start
        .checked_add(32)
        .ok_or_else(|| error!(GuardError::InvalidPumpSwapAccount))?;
    let bytes: [u8; 32] = data
        .get(start..end)
        .ok_or_else(|| error!(GuardError::InvalidPumpSwapAccount))?
        .try_into()
        .map_err(|_| error!(GuardError::InvalidPumpSwapAccount))?;
    Ok(Pubkey::new_from_array(bytes))
}

fn decode_pumpswap_pool_state(data: &[u8]) -> Result<PumpSwapPoolStateView> {
    // The original PumpSwap Pool layout is 245 bytes. Later fields were
    // appended over time; absent trailing fields have protocol-defined zero/false defaults.
    require!(
        data.len() >= 245 && data.get(0..8) == Some(&PUMP_SWAP_POOL_DISCRIMINATOR),
        GuardError::InvalidPumpSwapAccount
    );
    let index = u16::from_le_bytes(
        data.get(9..11)
            .ok_or_else(|| error!(GuardError::InvalidPumpSwapAccount))?
            .try_into()
            .map_err(|_| error!(GuardError::InvalidPumpSwapAccount))?,
    );
    let virtual_quote_reserves = if data.len() >= 261 {
        i128::from_le_bytes(
            data[245..261]
                .try_into()
                .map_err(|_| error!(GuardError::InvalidPumpSwapAccount))?,
        )
    } else {
        0
    };
    let creator_fee_bps = if data.len() >= 269 {
        u64::from_le_bytes(
            data[261..269]
                .try_into()
                .map_err(|_| error!(GuardError::InvalidPumpSwapAccount))?,
        )
    } else {
        0
    };
    Ok(PumpSwapPoolStateView {
        bump: data[8],
        index,
        creator: read_pumpswap_pubkey(data, 11)?,
        base_mint: read_pumpswap_pubkey(data, 43)?,
        quote_mint: read_pumpswap_pubkey(data, 75)?,
        base_vault: read_pumpswap_pubkey(data, 139)?,
        quote_vault: read_pumpswap_pubkey(data, 171)?,
        virtual_quote_reserves,
        creator_fee_bps,
        cashback_coin: data[244] != 0,
        holder_reward: data.get(270).copied().unwrap_or(0) != 0,
    })
}

fn validate_pumpswap_pool(
    pool: &AccountInfo,
    base_mint: &Pubkey,
    quote_mint: &Pubkey,
    base_vault: &AccountInfo,
    quote_vault: &AccountInfo,
    base_vault_amount: u64,
    quote_vault_amount: u64,
) -> Result<()> {
    require_keys_eq!(
        *pool.owner,
        PUMP_SWAP_PROGRAM_ID,
        GuardError::InvalidPumpSwapAccount
    );
    let data = pool.try_borrow_data()?;
    // Discovery can decode the 245-byte legacy prefix, but PumpSwap v2 may
    // top up older pool accounts. Until rent/top-up costs are modeled and tested,
    // the atomic execution adapter accepts only the full 287-byte layout.
    require!(data.len() >= 287, GuardError::InvalidPumpSwapAccount);
    let state = decode_pumpswap_pool_state(&data)?;
    require_keys_eq!(
        state.base_mint,
        *base_mint,
        GuardError::InvalidPumpSwapAccount
    );
    require_keys_eq!(
        state.quote_mint,
        *quote_mint,
        GuardError::InvalidPumpSwapAccount
    );
    require_keys_eq!(
        state.base_vault,
        base_vault.key(),
        GuardError::InvalidPumpSwapAccount
    );
    require_keys_eq!(
        state.quote_vault,
        quote_vault.key(),
        GuardError::InvalidPumpSwapAccount
    );
    // Cashback and holder-reward pools remain excluded until their additional fee paths are modeled.
    require!(
        !state.cashback_coin && !state.holder_reward,
        GuardError::InvalidPumpSwapAccount
    );
    require!(
        state.creator_fee_bps <= 10_000,
        GuardError::InvalidPumpSwapAccount
    );
    let index_seed = state.index.to_le_bytes();
    let (expected_pool, expected_bump) = Pubkey::find_program_address(
        &[
            b"pool",
            &index_seed,
            state.creator.as_ref(),
            state.base_mint.as_ref(),
            state.quote_mint.as_ref(),
        ],
        &PUMP_SWAP_PROGRAM_ID,
    );
    require_keys_eq!(
        pool.key(),
        expected_pool,
        GuardError::InvalidPumpSwapAccount
    );
    require!(
        state.bump == expected_bump,
        GuardError::InvalidPumpSwapAccount
    );
    let effective_quote_reserves = i128::from(quote_vault_amount)
        .checked_add(state.virtual_quote_reserves)
        .ok_or_else(|| error!(GuardError::InvalidPumpSwapAccount))?;
    require!(
        base_vault_amount > 0 && effective_quote_reserves > 0,
        GuardError::InvalidPumpSwapAccount
    );
    Ok(())
}

fn validate_pumpswap_shared_accounts(
    payer: &Pubkey,
    global_config: &AccountInfo,
    user_volume_accumulator: &AccountInfo,
    fee_config: &AccountInfo,
    buyback_fee_recipient: &Account<TokenAccount>,
    event_authority: &AccountInfo,
    wsol_mint: &Pubkey,
) -> Result<()> {
    require_keys_eq!(
        *global_config.owner,
        PUMP_SWAP_PROGRAM_ID,
        GuardError::InvalidPumpSwapAccount
    );
    let global_data = global_config.try_borrow_data()?;
    require!(
        global_data.len() >= 949
            && global_data.get(0..8) == Some(&PUMP_SWAP_GLOBAL_CONFIG_DISCRIMINATOR),
        GuardError::InvalidPumpSwapAccount
    );
    let expected_global =
        Pubkey::find_program_address(&[b"global_config"], &PUMP_SWAP_PROGRAM_ID).0;
    require_keys_eq!(
        global_config.key(),
        expected_global,
        GuardError::InvalidPumpSwapAccount
    );

    let mut buyback_recipient_is_valid = false;
    for index in 0..8usize {
        let recipient = read_pubkey(&global_data, 643 + index * 32)?;
        let expected_ata = Pubkey::find_program_address(
            &[
                recipient.as_ref(),
                anchor_spl::token::ID.as_ref(),
                wsol_mint.as_ref(),
            ],
            &ASSOCIATED_TOKEN_PROGRAM_ID,
        )
        .0;
        if expected_ata == buyback_fee_recipient.key()
            && buyback_fee_recipient.owner == recipient
            && buyback_fee_recipient.mint == *wsol_mint
        {
            buyback_recipient_is_valid = true;
            break;
        }
    }
    require!(
        buyback_recipient_is_valid,
        GuardError::InvalidPumpSwapBuybackRecipient
    );
    drop(global_data);

    require_keys_eq!(
        *fee_config.owner,
        PUMP_FEES_PROGRAM_ID,
        GuardError::InvalidPumpSwapFeeConfig
    );
    let fee_data = fee_config.try_borrow_data()?;
    require!(
        fee_data.len() >= 8 && fee_data.get(0..8) == Some(&PUMP_FEES_CONFIG_DISCRIMINATOR),
        GuardError::InvalidPumpSwapFeeConfig
    );
    let expected_fee_config = Pubkey::find_program_address(
        &[b"fee_config", PUMP_SWAP_PROGRAM_ID.as_ref()],
        &PUMP_FEES_PROGRAM_ID,
    )
    .0;
    require_keys_eq!(
        fee_config.key(),
        expected_fee_config,
        GuardError::InvalidPumpSwapFeeConfig
    );
    drop(fee_data);

    let expected_user_volume = Pubkey::find_program_address(
        &[b"user_volume_accumulator", payer.as_ref()],
        &PUMP_SWAP_PROGRAM_ID,
    )
    .0;
    require_keys_eq!(
        user_volume_accumulator.key(),
        expected_user_volume,
        GuardError::InvalidPumpSwapUserVolumeAccumulator
    );
    // Require this account to exist before the route so PumpSwap cannot create it
    // and charge unbudgeted rent inside the arbitrage transaction.
    require_keys_eq!(
        *user_volume_accumulator.owner,
        PUMP_SWAP_PROGRAM_ID,
        GuardError::InvalidPumpSwapUserVolumeAccumulator
    );
    let volume_data = user_volume_accumulator.try_borrow_data()?;
    require!(
        volume_data.len() >= 82
            && volume_data.get(0..8) == Some(&PUMP_USER_VOLUME_DISCRIMINATOR)
            && read_pumpswap_pubkey(&volume_data, 8)? == *payer,
        GuardError::InvalidPumpSwapUserVolumeAccumulator
    );
    let expected_event_authority =
        Pubkey::find_program_address(&[b"__event_authority"], &PUMP_SWAP_PROGRAM_ID).0;
    require_keys_eq!(
        event_authority.key(),
        expected_event_authority,
        GuardError::InvalidPumpSwapAccount
    );
    Ok(())
}

fn pumpswap_buy_exact_quote_in_v2_data(amount_in: u64, minimum_base_out: u64) -> Vec<u8> {
    let mut data = Vec::with_capacity(24);
    data.extend_from_slice(&PUMP_SWAP_BUY_EXACT_QUOTE_IN_V2_DISCRIMINATOR);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&minimum_base_out.to_le_bytes());
    data
}
fn pumpswap_simulation_return_data(
    amount_in: u64,
    intermediate_received: u64,
    wsol_before: u64,
    wsol_after: u64,
    intermediate_before: u64,
    intermediate_after: u64,
    min_net_profit_lamports: u64,
    network_fee_budget_lamports: u64,
    priority_fee_budget_lamports: u64,
    jito_tip_budget_lamports: u64,
) -> Vec<u8> {
    let mut data = Vec::with_capacity(89);
    data.extend_from_slice(&PUMP_SWAP_SIMULATION_RETURN_DISCRIMINATOR);
    data.push(1); // schema version
    for value in [
        amount_in,
        intermediate_received,
        wsol_before,
        wsol_after,
        intermediate_before,
        intermediate_after,
        min_net_profit_lamports,
        network_fee_budget_lamports,
        priority_fee_budget_lamports,
        jito_tip_budget_lamports,
    ] {
        data.extend_from_slice(&value.to_le_bytes());
    }
    data
}

fn raydium_clmm_simulation_return_data(
    amount_in: u64,
    intermediate_received: u64,
    base_before: u64,
    base_after: u64,
    intermediate_before: u64,
    intermediate_after: u64,
    min_net_profit_lamports: u64,
    network_fee_budget_lamports: u64,
    priority_fee_budget_lamports: u64,
    jito_tip_budget_lamports: u64,
) -> Vec<u8> {
    let mut data = Vec::with_capacity(89);
    data.extend_from_slice(b"APXCLM01");
    data.push(1);
    for value in [
        amount_in,
        intermediate_received,
        base_before,
        base_after,
        intermediate_before,
        intermediate_after,
        min_net_profit_lamports,
        network_fee_budget_lamports,
        priority_fee_budget_lamports,
        jito_tip_budget_lamports,
    ] {
        data.extend_from_slice(&value.to_le_bytes());
    }
    data
}

fn pumpswap_sell_v2_data(amount_in: u64, minimum_quote_out: u64) -> Vec<u8> {
    let mut data = Vec::with_capacity(24);
    data.extend_from_slice(&PUMP_SWAP_SELL_V2_DISCRIMINATOR);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&minimum_quote_out.to_le_bytes());
    data
}

pub struct RaydiumCpmm;
impl Id for RaydiumCpmm {
    fn id() -> Pubkey {
        RAYDIUM_CPMM_PROGRAM_ID
    }
}

fn swap_base_input_instruction_data(amount_in: u64, minimum_amount_out: u64) -> Vec<u8> {
    let mut data = Vec::with_capacity(24);
    // Anchor discriminator for global:swap_base_input, pinned to Raydium CPMM
    // interface commit 115df2779d53bacc7db9d0be2773a4b48a6d372b.
    data.extend_from_slice(&[0x8f, 0xbe, 0x5a, 0xda, 0xc4, 0x1e, 0x33, 0xde]);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&minimum_amount_out.to_le_bytes());
    data
}

// Replace this development address with the generated program address before deployment.
declare_id!("Fg6PaFpoGXkYsidMpWxTWqkZQ5f8m2Z3u7b7wV4hQk9");

#[program]
pub mod apexco_profit_guard {
    use super::*;

    /// Records the output-token balance immediately before a swap.
    /// Put this instruction before the DEX swap in the SAME Solana transaction.
    pub fn begin_check(ctx: Context<BeginCheck>) -> Result<()> {
        let snapshot = &mut ctx.accounts.snapshot;
        snapshot.authority = ctx.accounts.authority.key();
        snapshot.output_account = ctx.accounts.output_account.key();
        snapshot.output_mint = ctx.accounts.output_account.mint;
        snapshot.start_amount = ctx.accounts.output_account.amount;
        Ok(())
    }

    /// Verifies the output balance increased by at least min_profit base units.
    /// Put this instruction after the DEX swap in the SAME transaction. A failure
    /// aborts the transaction, reverting the swap and all preceding instructions.
    /// Performs one exact-input Raydium CPMM swap through CPI, then checks
    /// the actual post-CPI output-token balance delta before returning success.
    /// If the profit floor fails, Solana rolls back the entire CPI and this call.
    pub fn guarded_cpmm_swap(
        ctx: Context<GuardedCpmmSwap>,
        amount_in: u64,
        minimum_amount_out: u64,
        min_profit: u64,
    ) -> Result<()> {
        require!(amount_in > 0, GuardError::ZeroInputAmount);
        require!(minimum_amount_out > 0, GuardError::ZeroMinimumOutput);
        require_keys_neq!(
            ctx.accounts.input_token_account.key(),
            ctx.accounts.output_token_account.key(),
            GuardError::SameTokenAccount
        );
        require_keys_neq!(
            ctx.accounts.input_token_mint.key(),
            ctx.accounts.output_token_mint.key(),
            GuardError::SameTokenMint
        );

        validate_cpmm_pool(
            &ctx.accounts.pool_state.to_account_info(),
            &ctx.accounts.amm_config.to_account_info(),
            &ctx.accounts.observation_state.to_account_info(),
            &ctx.accounts.input_vault.to_account_info(),
            &ctx.accounts.output_vault.to_account_info(),
            &ctx.accounts.input_token_mint.key(),
            &ctx.accounts.output_token_mint.key(),
            &ctx.accounts.token_program.key(),
            &ctx.accounts.token_program.key(),
            &ctx.accounts.raydium_authority.to_account_info(),
        )?;

        let before = ctx.accounts.output_token_account.amount;
        let accounts = vec![
            AccountMeta::new_readonly(ctx.accounts.payer.key(), true),
            AccountMeta::new_readonly(ctx.accounts.raydium_authority.key(), false),
            AccountMeta::new_readonly(ctx.accounts.amm_config.key(), false),
            AccountMeta::new(ctx.accounts.pool_state.key(), false),
            AccountMeta::new(ctx.accounts.input_token_account.key(), false),
            AccountMeta::new(ctx.accounts.output_token_account.key(), false),
            AccountMeta::new(ctx.accounts.input_vault.key(), false),
            AccountMeta::new(ctx.accounts.output_vault.key(), false),
            AccountMeta::new_readonly(ctx.accounts.token_program.key(), false),
            AccountMeta::new_readonly(ctx.accounts.token_program.key(), false),
            AccountMeta::new_readonly(ctx.accounts.input_token_mint.key(), false),
            AccountMeta::new_readonly(ctx.accounts.output_token_mint.key(), false),
            AccountMeta::new(ctx.accounts.observation_state.key(), false),
        ];
        let instruction = Instruction {
            program_id: RAYDIUM_CPMM_PROGRAM_ID,
            accounts,
            data: swap_base_input_instruction_data(amount_in, minimum_amount_out),
        };
        let account_infos = [
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.raydium_authority.to_account_info(),
            ctx.accounts.amm_config.to_account_info(),
            ctx.accounts.pool_state.to_account_info(),
            ctx.accounts.input_token_account.to_account_info(),
            ctx.accounts.output_token_account.to_account_info(),
            ctx.accounts.input_vault.to_account_info(),
            ctx.accounts.output_vault.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.input_token_mint.to_account_info(),
            ctx.accounts.output_token_mint.to_account_info(),
            ctx.accounts.observation_state.to_account_info(),
            ctx.accounts.raydium_program.to_account_info(),
        ];
        invoke(&instruction, &account_infos)?;

        ctx.accounts.output_token_account.reload()?;
        let required = required_balance(before, min_profit)?;
        require!(
            ctx.accounts.output_token_account.amount >= required,
            GuardError::ProfitFloorNotMet
        );
        Ok(())
    }

    /// Executes a two-pool Raydium CPMM round trip in one instruction.
    /// The first leg swaps base -> intermediate; the second spends only the
    /// intermediate tokens received by this instruction and swaps back to base.
    /// Any CPI failure or unmet final same-asset profit floor reverts both legs.
    pub fn guarded_cpmm_round_trip(
        ctx: Context<GuardedCpmmRoundTrip>,
        amount_in: u64,
        minimum_intermediate_out: u64,
        minimum_return: u64,
        min_net_profit_lamports: u64,
        network_fee_budget_lamports: u64,
        priority_fee_budget_lamports: u64,
        jito_tip_budget_lamports: u64,
    ) -> Result<()> {
        require!(amount_in > 0, GuardError::ZeroInputAmount);
        require!(minimum_intermediate_out > 0, GuardError::ZeroMinimumOutput);
        require!(minimum_return > 0, GuardError::ZeroMinimumReturn);
        require!(min_net_profit_lamports > 0, GuardError::ZeroProfitFloor);
        require_keys_neq!(
            ctx.accounts.base_mint.key(),
            ctx.accounts.intermediate_mint.key(),
            GuardError::SameTokenMint
        );
        require_keys_neq!(
            ctx.accounts.base_token_account.key(),
            ctx.accounts.intermediate_token_account.key(),
            GuardError::SameTokenAccount
        );
        require_keys_neq!(
            ctx.accounts.pool_a_state.key(),
            ctx.accounts.pool_b_state.key(),
            GuardError::SamePool
        );

        validate_cpmm_pool(
            &ctx.accounts.pool_a_state.to_account_info(),
            &ctx.accounts.pool_a_amm_config.to_account_info(),
            &ctx.accounts.pool_a_observation.to_account_info(),
            &ctx.accounts.pool_a_base_vault.to_account_info(),
            &ctx.accounts.pool_a_intermediate_vault.to_account_info(),
            &ctx.accounts.base_mint.key(),
            &ctx.accounts.intermediate_mint.key(),
            &ctx.accounts.base_token_program.key(),
            &ctx.accounts.intermediate_token_program.key(),
            &ctx.accounts.raydium_authority.to_account_info(),
        )?;
        validate_cpmm_pool(
            &ctx.accounts.pool_b_state.to_account_info(),
            &ctx.accounts.pool_b_amm_config.to_account_info(),
            &ctx.accounts.pool_b_observation.to_account_info(),
            &ctx.accounts.pool_b_intermediate_vault.to_account_info(),
            &ctx.accounts.pool_b_base_vault.to_account_info(),
            &ctx.accounts.intermediate_mint.key(),
            &ctx.accounts.base_mint.key(),
            &ctx.accounts.intermediate_token_program.key(),
            &ctx.accounts.base_token_program.key(),
            &ctx.accounts.raydium_authority.to_account_info(),
        )?;

        let base_before = ctx.accounts.base_token_account.amount;
        let intermediate_before = ctx.accounts.intermediate_token_account.amount;

        // Leg 1: base asset -> intermediate asset.
        let leg_one = Instruction {
            program_id: RAYDIUM_CPMM_PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(ctx.accounts.payer.key(), true),
                AccountMeta::new_readonly(ctx.accounts.raydium_authority.key(), false),
                AccountMeta::new_readonly(ctx.accounts.pool_a_amm_config.key(), false),
                AccountMeta::new(ctx.accounts.pool_a_state.key(), false),
                AccountMeta::new(ctx.accounts.base_token_account.key(), false),
                AccountMeta::new(ctx.accounts.intermediate_token_account.key(), false),
                AccountMeta::new(ctx.accounts.pool_a_base_vault.key(), false),
                AccountMeta::new(ctx.accounts.pool_a_intermediate_vault.key(), false),
                AccountMeta::new_readonly(ctx.accounts.base_token_program.key(), false),
                AccountMeta::new_readonly(ctx.accounts.intermediate_token_program.key(), false),
                AccountMeta::new_readonly(ctx.accounts.base_mint.key(), false),
                AccountMeta::new_readonly(ctx.accounts.intermediate_mint.key(), false),
                AccountMeta::new(ctx.accounts.pool_a_observation.key(), false),
            ],
            data: swap_base_input_instruction_data(amount_in, minimum_intermediate_out),
        };
        let leg_one_infos = [
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.raydium_authority.to_account_info(),
            ctx.accounts.pool_a_amm_config.to_account_info(),
            ctx.accounts.pool_a_state.to_account_info(),
            ctx.accounts.base_token_account.to_account_info(),
            ctx.accounts.intermediate_token_account.to_account_info(),
            ctx.accounts.pool_a_base_vault.to_account_info(),
            ctx.accounts.pool_a_intermediate_vault.to_account_info(),
            ctx.accounts.base_token_program.to_account_info(),
            ctx.accounts.intermediate_token_program.to_account_info(),
            ctx.accounts.base_mint.to_account_info(),
            ctx.accounts.intermediate_mint.to_account_info(),
            ctx.accounts.pool_a_observation.to_account_info(),
            ctx.accounts.raydium_program.to_account_info(),
        ];
        invoke(&leg_one, &leg_one_infos)?;

        ctx.accounts.intermediate_token_account.reload()?;
        let intermediate_received = ctx
            .accounts
            .intermediate_token_account
            .amount
            .checked_sub(intermediate_before)
            .ok_or_else(|| error!(GuardError::AmountOverflow))?;
        require!(
            intermediate_received >= minimum_intermediate_out,
            GuardError::IntermediateFloorNotMet
        );
        require!(
            intermediate_received > 0,
            GuardError::ZeroIntermediateOutput
        );

        // Leg 2: spend only the intermediate-token delta from leg 1, then return
        // to the original base mint. Pre-existing intermediate inventory is untouched.
        let leg_two = Instruction {
            program_id: RAYDIUM_CPMM_PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(ctx.accounts.payer.key(), true),
                AccountMeta::new_readonly(ctx.accounts.raydium_authority.key(), false),
                AccountMeta::new_readonly(ctx.accounts.pool_b_amm_config.key(), false),
                AccountMeta::new(ctx.accounts.pool_b_state.key(), false),
                AccountMeta::new(ctx.accounts.intermediate_token_account.key(), false),
                AccountMeta::new(ctx.accounts.base_token_account.key(), false),
                AccountMeta::new(ctx.accounts.pool_b_intermediate_vault.key(), false),
                AccountMeta::new(ctx.accounts.pool_b_base_vault.key(), false),
                AccountMeta::new_readonly(ctx.accounts.intermediate_token_program.key(), false),
                AccountMeta::new_readonly(ctx.accounts.base_token_program.key(), false),
                AccountMeta::new_readonly(ctx.accounts.intermediate_mint.key(), false),
                AccountMeta::new_readonly(ctx.accounts.base_mint.key(), false),
                AccountMeta::new(ctx.accounts.pool_b_observation.key(), false),
            ],
            data: swap_base_input_instruction_data(intermediate_received, minimum_return),
        };
        let leg_two_infos = [
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.raydium_authority.to_account_info(),
            ctx.accounts.pool_b_amm_config.to_account_info(),
            ctx.accounts.pool_b_state.to_account_info(),
            ctx.accounts.intermediate_token_account.to_account_info(),
            ctx.accounts.base_token_account.to_account_info(),
            ctx.accounts.pool_b_intermediate_vault.to_account_info(),
            ctx.accounts.pool_b_base_vault.to_account_info(),
            ctx.accounts.intermediate_token_program.to_account_info(),
            ctx.accounts.base_token_program.to_account_info(),
            ctx.accounts.intermediate_mint.to_account_info(),
            ctx.accounts.base_mint.to_account_info(),
            ctx.accounts.pool_b_observation.to_account_info(),
            ctx.accounts.raydium_program.to_account_info(),
        ];
        invoke(&leg_two, &leg_two_infos)?;

        // The round trip must consume exactly the intermediate delta produced
        // by leg one. Any leftover delta would otherwise be stranded in the
        // user's account and misreported as a completed SOL -> token -> SOL route.
        ctx.accounts.intermediate_token_account.reload()?;
        require!(
            ctx.accounts.intermediate_token_account.amount == intermediate_before,
            GuardError::IntermediateBalanceNotRestored
        );

        ctx.accounts.base_token_account.reload()?;
        let required = required_balance_with_cost_budgets(
            base_before,
            min_net_profit_lamports,
            network_fee_budget_lamports,
            priority_fee_budget_lamports,
            jito_tip_budget_lamports,
        )?;
        require!(
            ctx.accounts.base_token_account.amount >= required,
            GuardError::ProfitFloorNotMet
        );
        Ok(())
    }

    /// Executes PumpSwap buy and sell CPIs across two distinct SOL-quoted pools.
    /// Both CPIs and the final WSOL profit guard run inside this one instruction.
    pub fn guarded_pumpswap_round_trip(
        ctx: Context<GuardedPumpSwapRoundTrip>,
        amount_in: u64,
        minimum_intermediate_out: u64,
        minimum_return: u64,
        min_net_profit_lamports: u64,
        network_fee_budget_lamports: u64,
        priority_fee_budget_lamports: u64,
        jito_tip_budget_lamports: u64,
    ) -> Result<()> {
        require!(amount_in > 0, GuardError::ZeroInputAmount);
        require!(
            minimum_intermediate_out > 0 && minimum_return > 0,
            GuardError::ZeroMinimumOutput
        );
        require!(min_net_profit_lamports > 0, GuardError::ZeroProfitFloor);
        require_keys_neq!(
            ctx.accounts.pool_a_state.key(),
            ctx.accounts.pool_b_state.key(),
            GuardError::SamePool
        );

        validate_pumpswap_shared_accounts(
            &ctx.accounts.payer.key(),
            &ctx.accounts.global_config.to_account_info(),
            &ctx.accounts.user_volume_accumulator.to_account_info(),
            &ctx.accounts.fee_config.to_account_info(),
            &ctx.accounts.buyback_fee_recipient,
            &ctx.accounts.event_authority.to_account_info(),
            &ctx.accounts.wsol_mint.key(),
        )?;
        validate_pumpswap_pool(
            &ctx.accounts.pool_a_state.to_account_info(),
            &ctx.accounts.intermediate_mint.key(),
            &ctx.accounts.wsol_mint.key(),
            &ctx.accounts.pool_a_base_vault.to_account_info(),
            &ctx.accounts.pool_a_quote_vault.to_account_info(),
            ctx.accounts.pool_a_base_vault.amount,
            ctx.accounts.pool_a_quote_vault.amount,
        )?;
        validate_pumpswap_pool(
            &ctx.accounts.pool_b_state.to_account_info(),
            &ctx.accounts.intermediate_mint.key(),
            &ctx.accounts.wsol_mint.key(),
            &ctx.accounts.pool_b_base_vault.to_account_info(),
            &ctx.accounts.pool_b_quote_vault.to_account_info(),
            ctx.accounts.pool_b_base_vault.amount,
            ctx.accounts.pool_b_quote_vault.amount,
        )?;

        let wsol_before = ctx.accounts.wsol_token_account.amount;
        let intermediate_before = ctx.accounts.intermediate_token_account.amount;
        let leg_one = Instruction {
            program_id: PUMP_SWAP_PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(ctx.accounts.pool_a_state.key(), false),
                AccountMeta::new(ctx.accounts.payer.key(), true),
                AccountMeta::new_readonly(ctx.accounts.global_config.key(), false),
                AccountMeta::new_readonly(ctx.accounts.intermediate_mint.key(), false),
                AccountMeta::new_readonly(ctx.accounts.wsol_mint.key(), false),
                AccountMeta::new(ctx.accounts.intermediate_token_account.key(), false),
                AccountMeta::new(ctx.accounts.wsol_token_account.key(), false),
                AccountMeta::new(ctx.accounts.pool_a_base_vault.key(), false),
                AccountMeta::new(ctx.accounts.pool_a_quote_vault.key(), false),
                AccountMeta::new_readonly(ctx.accounts.token_program.key(), false),
                AccountMeta::new_readonly(ctx.accounts.token_program.key(), false),
                AccountMeta::new_readonly(ctx.accounts.system_program.key(), false),
                AccountMeta::new(ctx.accounts.user_volume_accumulator.key(), false),
                AccountMeta::new_readonly(ctx.accounts.fee_config.key(), false),
                AccountMeta::new(ctx.accounts.buyback_fee_recipient.key(), false),
                AccountMeta::new_readonly(ctx.accounts.event_authority.key(), false),
                AccountMeta::new_readonly(ctx.accounts.pump_swap_program.key(), false),
            ],
            data: pumpswap_buy_exact_quote_in_v2_data(amount_in, minimum_intermediate_out),
        };
        let leg_one_infos = [
            ctx.accounts.pool_a_state.to_account_info(),
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.global_config.to_account_info(),
            ctx.accounts.intermediate_mint.to_account_info(),
            ctx.accounts.wsol_mint.to_account_info(),
            ctx.accounts.intermediate_token_account.to_account_info(),
            ctx.accounts.wsol_token_account.to_account_info(),
            ctx.accounts.pool_a_base_vault.to_account_info(),
            ctx.accounts.pool_a_quote_vault.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.system_program.to_account_info(),
            ctx.accounts.user_volume_accumulator.to_account_info(),
            ctx.accounts.fee_config.to_account_info(),
            ctx.accounts.buyback_fee_recipient.to_account_info(),
            ctx.accounts.event_authority.to_account_info(),
            ctx.accounts.pump_swap_program.to_account_info(),
        ];
        invoke(&leg_one, &leg_one_infos)?;

        ctx.accounts.intermediate_token_account.reload()?;
        let intermediate_received = ctx
            .accounts
            .intermediate_token_account
            .amount
            .checked_sub(intermediate_before)
            .ok_or_else(|| error!(GuardError::AmountOverflow))?;
        require!(
            intermediate_received >= minimum_intermediate_out && intermediate_received > 0,
            GuardError::IntermediateFloorNotMet
        );

        let leg_two = Instruction {
            program_id: PUMP_SWAP_PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(ctx.accounts.pool_b_state.key(), false),
                AccountMeta::new(ctx.accounts.payer.key(), true),
                AccountMeta::new_readonly(ctx.accounts.global_config.key(), false),
                AccountMeta::new_readonly(ctx.accounts.intermediate_mint.key(), false),
                AccountMeta::new_readonly(ctx.accounts.wsol_mint.key(), false),
                AccountMeta::new(ctx.accounts.intermediate_token_account.key(), false),
                AccountMeta::new(ctx.accounts.wsol_token_account.key(), false),
                AccountMeta::new(ctx.accounts.pool_b_base_vault.key(), false),
                AccountMeta::new(ctx.accounts.pool_b_quote_vault.key(), false),
                AccountMeta::new_readonly(ctx.accounts.token_program.key(), false),
                AccountMeta::new_readonly(ctx.accounts.token_program.key(), false),
                AccountMeta::new_readonly(ctx.accounts.system_program.key(), false),
                AccountMeta::new(ctx.accounts.user_volume_accumulator.key(), false),
                AccountMeta::new_readonly(ctx.accounts.fee_config.key(), false),
                AccountMeta::new(ctx.accounts.buyback_fee_recipient.key(), false),
                AccountMeta::new_readonly(ctx.accounts.event_authority.key(), false),
                AccountMeta::new_readonly(ctx.accounts.pump_swap_program.key(), false),
            ],
            data: pumpswap_sell_v2_data(intermediate_received, minimum_return),
        };
        let leg_two_infos = [
            ctx.accounts.pool_b_state.to_account_info(),
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.global_config.to_account_info(),
            ctx.accounts.intermediate_mint.to_account_info(),
            ctx.accounts.wsol_mint.to_account_info(),
            ctx.accounts.intermediate_token_account.to_account_info(),
            ctx.accounts.wsol_token_account.to_account_info(),
            ctx.accounts.pool_b_base_vault.to_account_info(),
            ctx.accounts.pool_b_quote_vault.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.system_program.to_account_info(),
            ctx.accounts.user_volume_accumulator.to_account_info(),
            ctx.accounts.fee_config.to_account_info(),
            ctx.accounts.buyback_fee_recipient.to_account_info(),
            ctx.accounts.event_authority.to_account_info(),
            ctx.accounts.pump_swap_program.to_account_info(),
        ];
        invoke(&leg_two, &leg_two_infos)?;

        ctx.accounts.wsol_token_account.reload()?;
        ctx.accounts.intermediate_token_account.reload()?;
        require!(
            ctx.accounts.intermediate_token_account.amount == intermediate_before,
            GuardError::IntermediateFloorNotMet
        );
        let required = required_balance_with_cost_budgets(
            wsol_before,
            min_net_profit_lamports,
            network_fee_budget_lamports,
            priority_fee_budget_lamports,
            jito_tip_budget_lamports,
        )?;
        require!(
            ctx.accounts.wsol_token_account.amount >= required,
            GuardError::ProfitFloorNotMet
        );
        // Return exact token-account deltas to the off-chain Devnet simulator.
        // This avoids inferring WSOL profit from the payer's native SOL balance,
        // which only changes by the network fee for this route.
        let simulation_data = pumpswap_simulation_return_data(
            amount_in,
            intermediate_received,
            wsol_before,
            ctx.accounts.wsol_token_account.amount,
            intermediate_before,
            ctx.accounts.intermediate_token_account.amount,
            min_net_profit_lamports,
            network_fee_budget_lamports,
            priority_fee_budget_lamports,
            jito_tip_budget_lamports,
        );
        set_return_data(&simulation_data);
        Ok(())
    }

    /// Executes one exact-input Raydium CLMM SwapV2 CPI and checks the actual
    /// user output-token balance delta. This adapter deliberately supports
    /// classic SPL Token accounts only; Token-2022 pool legs are rejected.
    pub fn guarded_clmm_swap<'info>(
        ctx: Context<'info, GuardedClmmSwap<'info>>,
        amount_in: u64,
        minimum_amount_out: u64,
        sqrt_price_limit_x64: u128,
        min_output_delta: u64,
    ) -> Result<()> {
        require!(amount_in > 0, GuardError::ZeroInputAmount);
        require!(minimum_amount_out > 0, GuardError::ZeroMinimumOutput);
        require!(min_output_delta > 0, GuardError::ZeroMinimumOutput);

        let zero_for_one = validate_clmm_pool(
            &ctx.accounts.pool_state.to_account_info(),
            &ctx.accounts.amm_config.to_account_info(),
            &ctx.accounts.observation_state.to_account_info(),
            &ctx.accounts.input_vault.to_account_info(),
            &ctx.accounts.output_vault.to_account_info(),
            &ctx.accounts.input_vault_mint.key(),
            &ctx.accounts.output_vault_mint.key(),
        )?;
        validate_clmm_tick_accounts(
            &ctx.accounts.pool_state.to_account_info(),
            ctx.remaining_accounts,
            zero_for_one,
        )?;

        let before = ctx.accounts.output_token_account.amount;
        let mut metas = vec![
            AccountMeta::new_readonly(ctx.accounts.payer.key(), true),
            AccountMeta::new_readonly(ctx.accounts.amm_config.key(), false),
            AccountMeta::new(ctx.accounts.pool_state.key(), false),
            AccountMeta::new(ctx.accounts.input_token_account.key(), false),
            AccountMeta::new(ctx.accounts.output_token_account.key(), false),
            AccountMeta::new(ctx.accounts.input_vault.key(), false),
            AccountMeta::new(ctx.accounts.output_vault.key(), false),
            AccountMeta::new(ctx.accounts.observation_state.key(), false),
            AccountMeta::new_readonly(ctx.accounts.token_program.key(), false),
            AccountMeta::new_readonly(ctx.accounts.token_program_2022.key(), false),
            AccountMeta::new_readonly(ctx.accounts.memo_program.key(), false),
            AccountMeta::new_readonly(ctx.accounts.input_vault_mint.key(), false),
            AccountMeta::new_readonly(ctx.accounts.output_vault_mint.key(), false),
        ];
        for account in ctx.remaining_accounts.iter() {
            metas.push(if account.is_writable {
                AccountMeta::new(account.key(), account.is_signer)
            } else {
                AccountMeta::new_readonly(account.key(), account.is_signer)
            });
        }

        let data =
            raydium_clmm_swap_v2_data(amount_in, minimum_amount_out, sqrt_price_limit_x64, true);

        let instruction = Instruction {
            program_id: RAYDIUM_CLMM_PROGRAM_ID,
            accounts: metas,
            data,
        };
        let mut infos = vec![
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.amm_config.to_account_info(),
            ctx.accounts.pool_state.to_account_info(),
            ctx.accounts.input_token_account.to_account_info(),
            ctx.accounts.output_token_account.to_account_info(),
            ctx.accounts.input_vault.to_account_info(),
            ctx.accounts.output_vault.to_account_info(),
            ctx.accounts.observation_state.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.token_program_2022.to_account_info(),
            ctx.accounts.memo_program.to_account_info(),
            ctx.accounts.input_vault_mint.to_account_info(),
            ctx.accounts.output_vault_mint.to_account_info(),
        ];
        infos.extend(ctx.remaining_accounts.iter().cloned());
        infos.push(ctx.accounts.raydium_clmm_program.to_account_info());
        invoke(&instruction, &infos)?;

        ctx.accounts.output_token_account.reload()?;
        let actual_delta = ctx
            .accounts
            .output_token_account
            .amount
            .checked_sub(before)
            .ok_or_else(|| error!(GuardError::AmountOverflow))?;
        require!(
            actual_delta >= minimum_amount_out,
            GuardError::ProfitFloorNotMet
        );
        require!(
            actual_delta >= min_output_delta,
            GuardError::ProfitFloorNotMet
        );
        Ok(())
    }

    /// Atomic WSOL -> intermediate -> WSOL round trip across two distinct Raydium CLMM pools.
    /// Both SwapV2 CPIs and the final inventory/profit checks execute in this one APEXCO instruction.
    pub fn guarded_raydium_clmm_round_trip<'info>(
        ctx: Context<'info, GuardedRaydiumClmmRoundTrip<'info>>,
        amount_in: u64,
        minimum_intermediate_out: u64,
        minimum_return: u64,
        sqrt_price_limit_a: u128,
        sqrt_price_limit_b: u128,
        first_leg_remaining_count: u8,
        min_net_profit_lamports: u64,
        network_fee_budget_lamports: u64,
        priority_fee_budget_lamports: u64,
        jito_tip_budget_lamports: u64,
    ) -> Result<()> {
        require!(amount_in > 0, GuardError::ZeroInputAmount);
        require!(
            minimum_intermediate_out > 0 && minimum_return > 0,
            GuardError::ZeroMinimumOutput
        );
        require!(min_net_profit_lamports > 0, GuardError::ZeroProfitFloor);
        require_keys_neq!(
            ctx.accounts.pool_a_state.key(),
            ctx.accounts.pool_b_state.key(),
            GuardError::SamePool
        );
        require_keys_neq!(
            ctx.accounts.base_token_account.key(),
            ctx.accounts.intermediate_token_account.key(),
            GuardError::SameTokenAccount
        );

        let (a_start, a_end, b_start, b_end) = clmm_remaining_group_bounds(
            ctx.remaining_accounts.len(),
            usize::from(first_leg_remaining_count),
        )?;
        let a_remaining = &ctx.remaining_accounts[a_start..a_end];
        let b_remaining = &ctx.remaining_accounts[b_start..b_end];

        let base_mint = ctx.accounts.base_mint.key();
        let intermediate_mint = ctx.accounts.intermediate_mint.key();
        require_keys_neq!(base_mint, intermediate_mint, GuardError::SameTokenMint);

        let a_zero_for_one = validate_clmm_pool(
            &ctx.accounts.pool_a_state.to_account_info(),
            &ctx.accounts.pool_a_amm_config.to_account_info(),
            &ctx.accounts.pool_a_observation_state.to_account_info(),
            &ctx.accounts.pool_a_base_vault.to_account_info(),
            &ctx.accounts.pool_a_intermediate_vault.to_account_info(),
            &base_mint,
            &intermediate_mint,
        )?;
        let b_zero_for_one = validate_clmm_pool(
            &ctx.accounts.pool_b_state.to_account_info(),
            &ctx.accounts.pool_b_amm_config.to_account_info(),
            &ctx.accounts.pool_b_observation_state.to_account_info(),
            &ctx.accounts.pool_b_intermediate_vault.to_account_info(),
            &ctx.accounts.pool_b_base_vault.to_account_info(),
            &intermediate_mint,
            &base_mint,
        )?;
        validate_clmm_tick_accounts(
            &ctx.accounts.pool_a_state.to_account_info(),
            a_remaining,
            a_zero_for_one,
        )?;
        validate_clmm_tick_accounts(
            &ctx.accounts.pool_b_state.to_account_info(),
            b_remaining,
            b_zero_for_one,
        )?;

        let base_before = ctx.accounts.base_token_account.amount;
        let intermediate_before = ctx.accounts.intermediate_token_account.amount;
        let payer = ctx.accounts.payer.to_account_info();
        let token_program = ctx.accounts.token_program.to_account_info();
        let token_2022 = ctx.accounts.token_program_2022.to_account_info();
        let memo = ctx.accounts.memo_program.to_account_info();
        let clmm_program = ctx.accounts.raydium_clmm_program.to_account_info();
        let base_mint_info = ctx.accounts.base_mint.to_account_info();
        let intermediate_mint_info = ctx.accounts.intermediate_mint.to_account_info();
        let base_user = ctx.accounts.base_token_account.to_account_info();
        let intermediate_user = ctx.accounts.intermediate_token_account.to_account_info();

        invoke_raydium_clmm_swap_v2(
            &payer,
            &ctx.accounts.pool_a_amm_config.to_account_info(),
            &ctx.accounts.pool_a_state.to_account_info(),
            &base_user,
            &intermediate_user,
            &ctx.accounts.pool_a_base_vault.to_account_info(),
            &ctx.accounts.pool_a_intermediate_vault.to_account_info(),
            &ctx.accounts.pool_a_observation_state.to_account_info(),
            &token_program,
            &token_2022,
            &memo,
            &base_mint_info,
            &intermediate_mint_info,
            a_remaining,
            &clmm_program,
            amount_in,
            minimum_intermediate_out,
            sqrt_price_limit_a,
        )?;

        ctx.accounts.intermediate_token_account.reload()?;
        let intermediate_received = ctx
            .accounts
            .intermediate_token_account
            .amount
            .checked_sub(intermediate_before)
            .ok_or_else(|| error!(GuardError::AmountOverflow))?;
        require!(
            intermediate_received >= minimum_intermediate_out && intermediate_received > 0,
            GuardError::IntermediateFloorNotMet
        );

        invoke_raydium_clmm_swap_v2(
            &payer,
            &ctx.accounts.pool_b_amm_config.to_account_info(),
            &ctx.accounts.pool_b_state.to_account_info(),
            &intermediate_user,
            &base_user,
            &ctx.accounts.pool_b_intermediate_vault.to_account_info(),
            &ctx.accounts.pool_b_base_vault.to_account_info(),
            &ctx.accounts.pool_b_observation_state.to_account_info(),
            &token_program,
            &token_2022,
            &memo,
            &intermediate_mint_info,
            &base_mint_info,
            b_remaining,
            &clmm_program,
            intermediate_received,
            minimum_return,
            sqrt_price_limit_b,
        )?;

        ctx.accounts.intermediate_token_account.reload()?;
        ctx.accounts.base_token_account.reload()?;
        require!(
            ctx.accounts.intermediate_token_account.amount == intermediate_before,
            GuardError::IntermediateFloorNotMet
        );
        let returned = ctx
            .accounts
            .base_token_account
            .amount
            .checked_sub(base_before)
            .ok_or_else(|| error!(GuardError::AmountOverflow))?;
        require!(returned >= minimum_return, GuardError::ProfitFloorNotMet);
        let required = required_balance_with_cost_budgets(
            base_before,
            min_net_profit_lamports,
            network_fee_budget_lamports,
            priority_fee_budget_lamports,
            jito_tip_budget_lamports,
        )?;
        require!(
            ctx.accounts.base_token_account.amount >= required,
            GuardError::ProfitFloorNotMet
        );
        let return_data = raydium_clmm_simulation_return_data(
            amount_in,
            intermediate_received,
            base_before,
            ctx.accounts.base_token_account.amount,
            intermediate_before,
            ctx.accounts.intermediate_token_account.amount,
            min_net_profit_lamports,
            network_fee_budget_lamports,
            priority_fee_budget_lamports,
            jito_tip_budget_lamports,
        );
        set_return_data(&return_data);
        Ok(())
    }

    /// Guarded exact-input Meteora DLMM swap using the published legacy SPL-token swap ABI.
    /// Bin arrays are supplied as remaining accounts and validated against the active bin.
    pub fn guarded_meteora_swap<'info>(
        ctx: Context<'info, GuardedMeteoraSwap<'info>>,
        amount_in: u64,
        minimum_amount_out: u64,
        min_output_delta: u64,
    ) -> Result<()> {
        require!(amount_in > 0, GuardError::ZeroInputAmount);
        require!(
            minimum_amount_out > 0 && min_output_delta > 0,
            GuardError::ZeroMinimumOutput
        );
        require_keys_neq!(
            ctx.accounts.user_token_in.key(),
            ctx.accounts.user_token_out.key(),
            GuardError::SameTokenAccount
        );
        let active_id = validate_meteora_pool(
            &ctx.accounts.lb_pair.to_account_info(),
            &ctx.accounts.reserve_x.to_account_info(),
            &ctx.accounts.reserve_y.to_account_info(),
            &ctx.accounts.oracle.to_account_info(),
            &ctx.accounts.token_x_mint.key(),
            &ctx.accounts.token_y_mint.key(),
            &ctx.accounts.input_mint.key(),
            &ctx.accounts.output_mint.key(),
        )?;
        if let Some(bitmap) = ctx.accounts.bin_array_bitmap_extension.as_ref() {
            validate_meteora_bitmap(
                &ctx.accounts.lb_pair.to_account_info(),
                &bitmap.to_account_info(),
            )?;
        }
        let swap_for_y = ctx.accounts.input_mint.key() == ctx.accounts.token_x_mint.key();
        validate_meteora_bin_arrays(
            &ctx.accounts.lb_pair.to_account_info(),
            active_id,
            swap_for_y,
            ctx.accounts
                .bin_array_bitmap_extension
                .as_ref()
                .map(|a| a.as_ref()),
            ctx.remaining_accounts,
        )?;
        let before = ctx.accounts.user_token_out.amount;
        let program_key = ctx.accounts.meteora_program.key();
        let bitmap_meta = ctx
            .accounts
            .bin_array_bitmap_extension
            .as_ref()
            .map(|account| AccountMeta::new(account.key(), false))
            .unwrap_or_else(|| AccountMeta::new_readonly(program_key, false));
        let host_fee_meta = ctx
            .accounts
            .host_fee_in
            .as_ref()
            .map(|account| AccountMeta::new(account.key(), false))
            .unwrap_or_else(|| AccountMeta::new_readonly(program_key, false));
        let mut metas = vec![
            AccountMeta::new(ctx.accounts.lb_pair.key(), false),
            bitmap_meta,
            AccountMeta::new(ctx.accounts.reserve_x.key(), false),
            AccountMeta::new(ctx.accounts.reserve_y.key(), false),
            AccountMeta::new(ctx.accounts.user_token_in.key(), false),
            AccountMeta::new(ctx.accounts.user_token_out.key(), false),
            AccountMeta::new_readonly(ctx.accounts.token_x_mint.key(), false),
            AccountMeta::new_readonly(ctx.accounts.token_y_mint.key(), false),
            AccountMeta::new(ctx.accounts.oracle.key(), false),
            host_fee_meta,
            AccountMeta::new_readonly(ctx.accounts.user.key(), true),
            AccountMeta::new_readonly(ctx.accounts.token_x_program.key(), false),
            AccountMeta::new_readonly(ctx.accounts.token_y_program.key(), false),
            AccountMeta::new_readonly(ctx.accounts.event_authority.key(), false),
            AccountMeta::new_readonly(program_key, false),
        ];
        for array in ctx.remaining_accounts.iter() {
            metas.push(AccountMeta::new(array.key(), false));
        }
        let mut data = Vec::with_capacity(24);
        data.extend_from_slice(&[248, 198, 158, 145, 225, 117, 135, 200]);
        data.extend_from_slice(&amount_in.to_le_bytes());
        data.extend_from_slice(&minimum_amount_out.to_le_bytes());
        let instruction = Instruction {
            program_id: METEORA_DLMM_PROGRAM_ID,
            accounts: metas,
            data,
        };
        let mut infos = vec![
            ctx.accounts.lb_pair.to_account_info(),
            ctx.accounts
                .bin_array_bitmap_extension
                .as_ref()
                .map(|a| a.to_account_info())
                .unwrap_or_else(|| ctx.accounts.meteora_program.to_account_info()),
            ctx.accounts.reserve_x.to_account_info(),
            ctx.accounts.reserve_y.to_account_info(),
            ctx.accounts.user_token_in.to_account_info(),
            ctx.accounts.user_token_out.to_account_info(),
            ctx.accounts.token_x_mint.to_account_info(),
            ctx.accounts.token_y_mint.to_account_info(),
            ctx.accounts.oracle.to_account_info(),
            ctx.accounts
                .host_fee_in
                .as_ref()
                .map(|a| a.to_account_info())
                .unwrap_or_else(|| ctx.accounts.meteora_program.to_account_info()),
            ctx.accounts.user.to_account_info(),
            ctx.accounts.token_x_program.to_account_info(),
            ctx.accounts.token_y_program.to_account_info(),
            ctx.accounts.event_authority.to_account_info(),
            ctx.accounts.meteora_program.to_account_info(),
        ];
        infos.extend(ctx.remaining_accounts.iter().cloned());
        invoke(&instruction, &infos)?;
        ctx.accounts.user_token_out.reload()?;
        let delta = ctx
            .accounts
            .user_token_out
            .amount
            .checked_sub(before)
            .ok_or_else(|| error!(GuardError::AmountOverflow))?;
        require!(
            delta >= minimum_amount_out && delta >= min_output_delta,
            GuardError::ProfitFloorNotMet
        );
        Ok(())
    }

    /// Guarded exact-input classic-SPL Orca Whirlpool swap using the legacy swap ABI.
    /// This adapter accepts three validated fixed-size tick arrays and a canonical oracle PDA.
    pub fn guarded_orca_swap<'info>(
        ctx: Context<'info, GuardedOrcaSwap<'info>>,
        amount_in: u64,
        minimum_amount_out: u64,
        sqrt_price_limit: u128,
        a_to_b: bool,
        min_output_delta: u64,
    ) -> Result<()> {
        require!(amount_in > 0, GuardError::ZeroInputAmount);
        require!(
            minimum_amount_out > 0 && min_output_delta > 0,
            GuardError::ZeroMinimumOutput
        );
        require_keys_neq!(
            ctx.accounts.token_owner_account_a.key(),
            ctx.accounts.token_owner_account_b.key(),
            GuardError::SameTokenAccount
        );
        let (tick_spacing, current_tick) = validate_orca_pool(
            &ctx.accounts.whirlpool.to_account_info(),
            &ctx.accounts.token_mint_a.key(),
            &ctx.accounts.token_mint_b.key(),
            &ctx.accounts.token_vault_a.to_account_info(),
            &ctx.accounts.token_vault_b.to_account_info(),
            &ctx.accounts.oracle.to_account_info(),
        )?;
        let ticks_per_array = 88i32
            .checked_mul(i32::from(tick_spacing))
            .ok_or_else(|| error!(GuardError::InvalidOrcaTickArray))?;
        let active_start = current_tick.div_euclid(ticks_per_array) * ticks_per_array;
        let direction = if a_to_b { -1i32 } else { 1i32 };
        let starts = [
            active_start,
            active_start + direction * ticks_per_array,
            active_start + direction * 2 * ticks_per_array,
        ];
        validate_orca_tick_array(
            &ctx.accounts.whirlpool.to_account_info(),
            &ctx.accounts.tick_array_0.to_account_info(),
            starts[0],
        )?;
        validate_orca_tick_array(
            &ctx.accounts.whirlpool.to_account_info(),
            &ctx.accounts.tick_array_1.to_account_info(),
            starts[1],
        )?;
        validate_orca_tick_array(
            &ctx.accounts.whirlpool.to_account_info(),
            &ctx.accounts.tick_array_2.to_account_info(),
            starts[2],
        )?;
        let before = if a_to_b {
            ctx.accounts.token_owner_account_b.amount
        } else {
            ctx.accounts.token_owner_account_a.amount
        };
        let mut data = Vec::with_capacity(34);
        data.extend_from_slice(&[248, 198, 158, 145, 225, 117, 135, 200]);
        data.extend_from_slice(&amount_in.to_le_bytes());
        data.extend_from_slice(&minimum_amount_out.to_le_bytes());
        data.extend_from_slice(&sqrt_price_limit.to_le_bytes());
        data.push(1);
        data.push(u8::from(a_to_b));
        let instruction = Instruction {
            program_id: ORCA_WHIRLPOOL_PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(ctx.accounts.token_program.key(), false),
                AccountMeta::new_readonly(ctx.accounts.token_authority.key(), true),
                AccountMeta::new(ctx.accounts.whirlpool.key(), false),
                AccountMeta::new(ctx.accounts.token_owner_account_a.key(), false),
                AccountMeta::new(ctx.accounts.token_vault_a.key(), false),
                AccountMeta::new(ctx.accounts.token_owner_account_b.key(), false),
                AccountMeta::new(ctx.accounts.token_vault_b.key(), false),
                AccountMeta::new(ctx.accounts.tick_array_0.key(), false),
                AccountMeta::new(ctx.accounts.tick_array_1.key(), false),
                AccountMeta::new(ctx.accounts.tick_array_2.key(), false),
                AccountMeta::new(ctx.accounts.oracle.key(), false),
            ],
            data,
        };
        let infos = [
            ctx.accounts.token_program.to_account_info(),
            ctx.accounts.token_authority.to_account_info(),
            ctx.accounts.whirlpool.to_account_info(),
            ctx.accounts.token_owner_account_a.to_account_info(),
            ctx.accounts.token_vault_a.to_account_info(),
            ctx.accounts.token_owner_account_b.to_account_info(),
            ctx.accounts.token_vault_b.to_account_info(),
            ctx.accounts.tick_array_0.to_account_info(),
            ctx.accounts.tick_array_1.to_account_info(),
            ctx.accounts.tick_array_2.to_account_info(),
            ctx.accounts.oracle.to_account_info(),
            ctx.accounts.orca_program.to_account_info(),
        ];
        invoke(&instruction, &infos)?;
        let delta = if a_to_b {
            ctx.accounts.token_owner_account_b.reload()?;
            ctx.accounts
                .token_owner_account_b
                .amount
                .checked_sub(before)
        } else {
            ctx.accounts.token_owner_account_a.reload()?;
            ctx.accounts
                .token_owner_account_a
                .amount
                .checked_sub(before)
        }
        .ok_or_else(|| error!(GuardError::AmountOverflow))?;
        require!(
            delta >= minimum_amount_out && delta >= min_output_delta,
            GuardError::ProfitFloorNotMet
        );
        Ok(())
    }

    /// Atomic two-venue SOL round trip. Both venue orders are supported:
    /// Meteora -> Orca or Orca -> Meteora. Any second-leg failure or net-profit
    /// floor failure reverts the first swap with the enclosing Solana transaction.
    pub fn guarded_meteora_orca_round_trip<'info>(
        ctx: Context<'info, GuardedMeteoraOrcaRoundTrip<'info>>,
        order: MixedRouteOrder,
        amount_in: u64,
        minimum_intermediate_out: u64,
        minimum_return: u64,
        sqrt_price_limit: u128,
        min_net_profit_lamports: u64,
        network_fee_budget_lamports: u64,
        priority_fee_budget_lamports: u64,
        jito_tip_budget_lamports: u64,
    ) -> Result<()> {
        require!(amount_in > 0, GuardError::ZeroInputAmount);
        require!(
            minimum_intermediate_out > 0 && minimum_return > 0,
            GuardError::ZeroMinimumOutput
        );
        require!(min_net_profit_lamports > 0, GuardError::ZeroProfitFloor);
        require_keys_neq!(
            ctx.accounts.base_token_account.key(),
            ctx.accounts.intermediate_token_account.key(),
            GuardError::SameTokenAccount
        );
        let base_mint = ctx.accounts.base_mint.key();
        let intermediate_mint = ctx.accounts.intermediate_mint.key();
        require_keys_neq!(base_mint, intermediate_mint, GuardError::SameTokenMint);
        let active_id = validate_meteora_pool(
            &ctx.accounts.meteora_lb_pair.to_account_info(),
            &ctx.accounts.meteora_reserve_x.to_account_info(),
            &ctx.accounts.meteora_reserve_y.to_account_info(),
            &ctx.accounts.meteora_oracle.to_account_info(),
            &ctx.accounts.meteora_token_x_mint.key(),
            &ctx.accounts.meteora_token_y_mint.key(),
            &base_mint,
            &intermediate_mint,
        )?;
        if let Some(bitmap) = ctx.accounts.meteora_bitmap_extension.as_ref() {
            validate_meteora_bitmap(
                &ctx.accounts.meteora_lb_pair.to_account_info(),
                &bitmap.to_account_info(),
            )?;
        }
        let meteora_input_mint = match order {
            MixedRouteOrder::MeteoraThenOrca => base_mint,
            MixedRouteOrder::OrcaThenMeteora => intermediate_mint,
        };
        let swap_for_y = meteora_input_mint == ctx.accounts.meteora_token_x_mint.key();
        validate_meteora_bin_arrays(
            &ctx.accounts.meteora_lb_pair.to_account_info(),
            active_id,
            swap_for_y,
            ctx.accounts
                .meteora_bitmap_extension
                .as_ref()
                .map(|a| a.as_ref()),
            ctx.remaining_accounts,
        )?;
        let (orca_spacing, orca_tick) = validate_orca_pool(
            &ctx.accounts.orca_whirlpool.to_account_info(),
            &ctx.accounts.orca_token_mint_a.key(),
            &ctx.accounts.orca_token_mint_b.key(),
            &ctx.accounts.orca_token_vault_a.to_account_info(),
            &ctx.accounts.orca_token_vault_b.to_account_info(),
            &ctx.accounts.orca_oracle.to_account_info(),
        )?;
        require!(
            (ctx.accounts.orca_token_mint_a.key() == base_mint
                && ctx.accounts.orca_token_mint_b.key() == intermediate_mint)
                || (ctx.accounts.orca_token_mint_a.key() == intermediate_mint
                    && ctx.accounts.orca_token_mint_b.key() == base_mint),
            GuardError::InvalidOrcaAccount
        );
        let orca_input_is_a = match order {
            MixedRouteOrder::MeteoraThenOrca => {
                ctx.accounts.orca_token_mint_a.key() == intermediate_mint
            }
            MixedRouteOrder::OrcaThenMeteora => ctx.accounts.orca_token_mint_a.key() == base_mint,
        };
        let ticks_per_array = 88i32
            .checked_mul(i32::from(orca_spacing))
            .ok_or_else(|| error!(GuardError::InvalidOrcaTickArray))?;
        let active_start = orca_tick.div_euclid(ticks_per_array) * ticks_per_array;
        let direction = if orca_input_is_a { -1i32 } else { 1i32 };
        let expected_starts = [
            active_start,
            active_start + direction * ticks_per_array,
            active_start + direction * 2 * ticks_per_array,
        ];
        validate_orca_tick_array(
            &ctx.accounts.orca_whirlpool.to_account_info(),
            &ctx.accounts.orca_tick_array_0.to_account_info(),
            expected_starts[0],
        )?;
        validate_orca_tick_array(
            &ctx.accounts.orca_whirlpool.to_account_info(),
            &ctx.accounts.orca_tick_array_1.to_account_info(),
            expected_starts[1],
        )?;
        validate_orca_tick_array(
            &ctx.accounts.orca_whirlpool.to_account_info(),
            &ctx.accounts.orca_tick_array_2.to_account_info(),
            expected_starts[2],
        )?;
        let base_before = ctx.accounts.base_token_account.amount;
        let intermediate_before = ctx.accounts.intermediate_token_account.amount;
        let base_info = ctx.accounts.base_token_account.to_account_info();
        let intermediate_info = ctx.accounts.intermediate_token_account.to_account_info();
        let meteora_user_in = if order == MixedRouteOrder::MeteoraThenOrca {
            &base_info
        } else {
            &intermediate_info
        };
        let meteora_user_out = if order == MixedRouteOrder::MeteoraThenOrca {
            &intermediate_info
        } else {
            &base_info
        };
        let token_x_program_info = ctx.accounts.meteora_token_x_program.to_account_info();
        let token_y_program_info = ctx.accounts.meteora_token_y_program.to_account_info();
        let bitmap_info = ctx
            .accounts
            .meteora_bitmap_extension
            .as_ref()
            .map(|a| a.to_account_info());
        let bin_arrays = ctx.remaining_accounts;
        let orca_user_a = if ctx.accounts.orca_token_mint_a.key() == base_mint {
            &base_info
        } else {
            &intermediate_info
        };
        let orca_user_b = if ctx.accounts.orca_token_mint_b.key() == base_mint {
            &base_info
        } else {
            &intermediate_info
        };
        let orca_tick_0_info = ctx.accounts.orca_tick_array_0.to_account_info();
        let orca_tick_1_info = ctx.accounts.orca_tick_array_1.to_account_info();
        let orca_tick_2_info = ctx.accounts.orca_tick_array_2.to_account_info();
        let orca_ticks = [&orca_tick_0_info, &orca_tick_1_info, &orca_tick_2_info];
        let orca_a_to_b = orca_input_is_a;
        match order {
            MixedRouteOrder::MeteoraThenOrca => {
                invoke_meteora_leg(
                    &ctx.accounts.payer.to_account_info(),
                    &ctx.accounts.meteora_lb_pair.to_account_info(),
                    bitmap_info.as_ref(),
                    &ctx.accounts.meteora_reserve_x.to_account_info(),
                    &ctx.accounts.meteora_reserve_y.to_account_info(),
                    meteora_user_in,
                    meteora_user_out,
                    &ctx.accounts.meteora_token_x_mint.to_account_info(),
                    &ctx.accounts.meteora_token_y_mint.to_account_info(),
                    &ctx.accounts.meteora_oracle.to_account_info(),
                    &token_x_program_info,
                    &token_y_program_info,
                    &ctx.accounts.meteora_event_authority.to_account_info(),
                    &ctx.accounts.meteora_program.to_account_info(),
                    bin_arrays,
                    amount_in,
                    minimum_intermediate_out,
                )?;
                ctx.accounts.intermediate_token_account.reload()?;
                let received = ctx
                    .accounts
                    .intermediate_token_account
                    .amount
                    .checked_sub(intermediate_before)
                    .ok_or_else(|| error!(GuardError::AmountOverflow))?;
                require!(
                    received >= minimum_intermediate_out && received > 0,
                    GuardError::IntermediateFloorNotMet
                );
                invoke_orca_leg(
                    &ctx.accounts.orca_token_program.to_account_info(),
                    &ctx.accounts.payer.to_account_info(),
                    &ctx.accounts.orca_whirlpool.to_account_info(),
                    orca_user_a,
                    &ctx.accounts.orca_token_vault_a.to_account_info(),
                    orca_user_b,
                    &ctx.accounts.orca_token_vault_b.to_account_info(),
                    orca_ticks,
                    &ctx.accounts.orca_oracle.to_account_info(),
                    &ctx.accounts.orca_program.to_account_info(),
                    received,
                    minimum_return,
                    sqrt_price_limit,
                    orca_a_to_b,
                )?;
            }
            MixedRouteOrder::OrcaThenMeteora => {
                invoke_orca_leg(
                    &ctx.accounts.orca_token_program.to_account_info(),
                    &ctx.accounts.payer.to_account_info(),
                    &ctx.accounts.orca_whirlpool.to_account_info(),
                    orca_user_a,
                    &ctx.accounts.orca_token_vault_a.to_account_info(),
                    orca_user_b,
                    &ctx.accounts.orca_token_vault_b.to_account_info(),
                    orca_ticks,
                    &ctx.accounts.orca_oracle.to_account_info(),
                    &ctx.accounts.orca_program.to_account_info(),
                    amount_in,
                    minimum_intermediate_out,
                    sqrt_price_limit,
                    orca_a_to_b,
                )?;
                ctx.accounts.intermediate_token_account.reload()?;
                let received = ctx
                    .accounts
                    .intermediate_token_account
                    .amount
                    .checked_sub(intermediate_before)
                    .ok_or_else(|| error!(GuardError::AmountOverflow))?;
                require!(
                    received >= minimum_intermediate_out && received > 0,
                    GuardError::IntermediateFloorNotMet
                );
                invoke_meteora_leg(
                    &ctx.accounts.payer.to_account_info(),
                    &ctx.accounts.meteora_lb_pair.to_account_info(),
                    bitmap_info.as_ref(),
                    &ctx.accounts.meteora_reserve_x.to_account_info(),
                    &ctx.accounts.meteora_reserve_y.to_account_info(),
                    meteora_user_in,
                    meteora_user_out,
                    &ctx.accounts.meteora_token_x_mint.to_account_info(),
                    &ctx.accounts.meteora_token_y_mint.to_account_info(),
                    &ctx.accounts.meteora_oracle.to_account_info(),
                    &token_x_program_info,
                    &token_y_program_info,
                    &ctx.accounts.meteora_event_authority.to_account_info(),
                    &ctx.accounts.meteora_program.to_account_info(),
                    bin_arrays,
                    received,
                    minimum_return,
                )?;
            }
        }
        // The second venue must return the exact intermediate-token inventory
        // to its pre-route level. This prevents a route from appearing profitable
        // in the base asset while silently consuming pre-existing intermediate funds.
        ctx.accounts.intermediate_token_account.reload()?;
        require!(
            ctx.accounts.intermediate_token_account.amount == intermediate_before,
            GuardError::IntermediateFloorNotMet
        );
        ctx.accounts.base_token_account.reload()?;
        let required = required_balance_with_cost_budgets(
            base_before,
            min_net_profit_lamports,
            network_fee_budget_lamports,
            priority_fee_budget_lamports,
            jito_tip_budget_lamports,
        )?;
        require!(
            ctx.accounts.base_token_account.amount >= required,
            GuardError::ProfitFloorNotMet
        );
        Ok(())
    }
    /// Wraps native SOL into an existing canonical WSOL token account.
    /// The account must already exist and be owned by the signing wallet.
    pub fn wrap_native_sol(ctx: Context<WrapNativeSol>, lamports: u64) -> Result<()> {
        require!(lamports > 0, GuardError::ZeroInputAmount);

        anchor_lang::system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.payer.to_account_info(),
                    to: ctx.accounts.wsol_account.to_account_info(),
                },
            ),
            lamports,
        )?;

        token::sync_native(CpiContext::new(
            ctx.accounts.token_program.key(),
            SyncNative {
                account: ctx.accounts.wsol_account.to_account_info(),
            },
        ))?;
        ctx.accounts.wsol_account.reload()?;
        Ok(())
    }

    /// Closes a canonical WSOL token account and returns its lamports
    /// (wrapped SOL plus rent reserve) to the wallet authority.
    pub fn unwrap_native_sol(ctx: Context<UnwrapNativeSol>) -> Result<()> {
        token::close_account(CpiContext::new(
            ctx.accounts.token_program.key(),
            CloseAccount {
                account: ctx.accounts.wsol_account.to_account_info(),
                destination: ctx.accounts.payer.to_account_info(),
                authority: ctx.accounts.payer.to_account_info(),
            },
        ))?;
        Ok(())
    }

    /// Verifies a swap performed between begin_check and verify_profit in the
    /// same transaction. A failed floor reverts all preceding instructions.
    pub fn verify_profit(ctx: Context<VerifyProfit>, min_profit: u64) -> Result<()> {
        require!(min_profit > 0, GuardError::ZeroProfitFloor);
        let snapshot = &ctx.accounts.snapshot;
        let output = &ctx.accounts.output_account;

        require_keys_eq!(
            snapshot.authority,
            ctx.accounts.authority.key(),
            GuardError::WrongAuthority
        );
        require_keys_eq!(
            snapshot.output_account,
            output.key(),
            GuardError::WrongOutputAccount
        );
        require_keys_eq!(
            snapshot.output_mint,
            output.mint,
            GuardError::WrongOutputMint
        );
        require_keys_eq!(
            output.owner,
            ctx.accounts.authority.key(),
            GuardError::WrongTokenOwner
        );

        let required = required_balance(snapshot.start_amount, min_profit)?;
        require!(output.amount >= required, GuardError::ProfitFloorNotMet);
        Ok(())
    }
}

#[derive(Accounts)]
pub struct GuardedCpmmSwap<'info> {
    pub payer: Signer<'info>,
    #[account(
        mut,
        token::mint = input_token_mint,
        token::authority = payer
    )]
    pub input_token_account: Account<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = output_token_mint,
        token::authority = payer
    )]
    pub output_token_account: Account<'info, TokenAccount>,
    /// Raydium CPMM input vault must hold the exact input mint and be controlled by its canonical PDA.
    #[account(mut, token::mint = input_token_mint, token::authority = raydium_authority)]
    pub input_vault: Account<'info, TokenAccount>,
    /// Raydium CPMM output vault must hold the exact output mint and be controlled by its canonical PDA.
    #[account(mut, token::mint = output_token_mint, token::authority = raydium_authority)]
    pub output_vault: Account<'info, TokenAccount>,
    #[account(address = input_vault.mint)]
    pub input_token_mint: Account<'info, Mint>,
    #[account(address = output_vault.mint)]
    pub output_token_mint: Account<'info, Mint>,
    /// The executable Raydium CPMM program, pinned by the selected build feature.
    pub raydium_program: Program<'info, RaydiumCpmm>,
    /// CHECK: Raydium's global authority PDA, derived under the pinned program ID.
    #[account(
        seeds = [RAYDIUM_AUTH_SEED.as_bytes()],
        bump,
        seeds::program = RAYDIUM_CPMM_PROGRAM_ID
    )]
    pub raydium_authority: UncheckedAccount<'info>,
    /// CHECK: Raydium validates the config address against the pool state in its CPI.
    #[account(owner = RAYDIUM_CPMM_PROGRAM_ID)]
    pub amm_config: UncheckedAccount<'info>,
    /// CHECK: Raydium validates pool state and vault mapping in its CPI.
    #[account(mut, owner = RAYDIUM_CPMM_PROGRAM_ID)]
    pub pool_state: UncheckedAccount<'info>,
    /// CHECK: Raydium validates the observation state against the pool.
    #[account(mut, owner = RAYDIUM_CPMM_PROGRAM_ID)]
    pub observation_state: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct GuardedCpmmRoundTrip<'info> {
    pub payer: Signer<'info>,
    #[account(mut, token::mint = base_mint, token::authority = payer)]
    pub base_token_account: Account<'info, TokenAccount>,
    #[account(mut, token::mint = intermediate_mint, token::authority = payer)]
    pub intermediate_token_account: Account<'info, TokenAccount>,
    #[account(address = WRAPPED_SOL_MINT)]
    pub base_mint: Account<'info, Mint>,
    // Any classic SPL token mint may be used as the trade asset. Token-2022
    // requires a separate adapter and is intentionally rejected by this account type.
    #[account(constraint = intermediate_mint.key() != WRAPPED_SOL_MINT @ GuardError::SameTokenMint)]
    pub intermediate_mint: Account<'info, Mint>,
    pub base_token_program: Program<'info, Token>,
    pub intermediate_token_program: Program<'info, Token>,
    pub raydium_program: Program<'info, RaydiumCpmm>,
    /// CHECK: Canonical Raydium CPMM global authority PDA.
    #[account(seeds = [RAYDIUM_AUTH_SEED.as_bytes()], bump, seeds::program = RAYDIUM_CPMM_PROGRAM_ID)]
    pub raydium_authority: UncheckedAccount<'info>,

    /// Pool A: base -> intermediate.
    /// CHECK: Raydium validates config/pool relationship during CPI.
    #[account(owner = RAYDIUM_CPMM_PROGRAM_ID)]
    pub pool_a_amm_config: UncheckedAccount<'info>,
    /// CHECK: Raydium validates pool state and vault mapping during CPI.
    #[account(mut, owner = RAYDIUM_CPMM_PROGRAM_ID)]
    pub pool_a_state: UncheckedAccount<'info>,
    /// Pool A's base reserve must be the WSOL mint and use Raydium's vault authority.
    #[account(mut, token::mint = base_mint, token::authority = raydium_authority)]
    pub pool_a_base_vault: Account<'info, TokenAccount>,
    /// Pool A's intermediate reserve must match the exact intermediate mint.
    #[account(mut, token::mint = intermediate_mint, token::authority = raydium_authority)]
    pub pool_a_intermediate_vault: Account<'info, TokenAccount>,
    /// CHECK: Raydium validates the observation key against pool A.
    #[account(mut, owner = RAYDIUM_CPMM_PROGRAM_ID)]
    pub pool_a_observation: UncheckedAccount<'info>,

    /// Pool B: intermediate -> base.
    /// CHECK: Raydium validates config/pool relationship during CPI.
    #[account(owner = RAYDIUM_CPMM_PROGRAM_ID)]
    pub pool_b_amm_config: UncheckedAccount<'info>,
    /// CHECK: Raydium validates pool state and vault mapping during CPI.
    #[account(mut, owner = RAYDIUM_CPMM_PROGRAM_ID)]
    pub pool_b_state: UncheckedAccount<'info>,
    /// Pool B's input reserve must match the intermediate mint from leg one.
    #[account(mut, token::mint = intermediate_mint, token::authority = raydium_authority)]
    pub pool_b_intermediate_vault: Account<'info, TokenAccount>,
    /// Pool B's output reserve must return to the original WSOL mint.
    #[account(mut, token::mint = base_mint, token::authority = raydium_authority)]
    pub pool_b_base_vault: Account<'info, TokenAccount>,
    /// CHECK: Raydium validates the observation key against pool B.
    #[account(mut, owner = RAYDIUM_CPMM_PROGRAM_ID)]
    pub pool_b_observation: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct GuardedPumpSwapRoundTrip<'info> {
    /// PumpSwap CPI requires a writable signer for its user account.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, token::mint = wsol_mint, token::authority = payer)]
    pub wsol_token_account: Account<'info, TokenAccount>,
    #[account(mut, token::mint = intermediate_mint, token::authority = payer)]
    pub intermediate_token_account: Account<'info, TokenAccount>,
    #[account(address = WRAPPED_SOL_MINT)]
    pub wsol_mint: Account<'info, Mint>,
    #[account(constraint = intermediate_mint.key() != WRAPPED_SOL_MINT @ GuardError::SameTokenMint)]
    pub intermediate_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// CHECK: PumpSwap GlobalConfig PDA and discriminator are validated by the adapter.
    #[account(mut, owner = PUMP_SWAP_PROGRAM_ID, seeds = [b"global_config"], bump, seeds::program = PUMP_SWAP_PROGRAM_ID)]
    pub global_config: UncheckedAccount<'info>,
    /// CHECK: Must be a preinitialized PumpSwap user-volume PDA; this avoids unbudgeted rent in the route.
    #[account(mut, seeds = [b"user_volume_accumulator", payer.key().as_ref()], bump, seeds::program = PUMP_SWAP_PROGRAM_ID)]
    pub user_volume_accumulator: UncheckedAccount<'info>,
    /// CHECK: Pump Fees fee_config PDA and discriminator are validated by the adapter.
    #[account(owner = PUMP_FEES_PROGRAM_ID, seeds = [b"fee_config", PUMP_SWAP_PROGRAM_ID.as_ref()], bump, seeds::program = PUMP_FEES_PROGRAM_ID)]
    pub fee_config: UncheckedAccount<'info>,
    /// CHECK: Must be a canonical WSOL ATA of a recipient in GlobalConfig.buyback_fee_recipients.
    #[account(mut, token::mint = wsol_mint)]
    pub buyback_fee_recipient: Account<'info, TokenAccount>,
    /// CHECK: Canonical PumpSwap event-authority PDA.
    #[account(seeds = [b"__event_authority"], bump, seeds::program = PUMP_SWAP_PROGRAM_ID)]
    pub event_authority: UncheckedAccount<'info>,
    pub pump_swap_program: Program<'info, PumpSwap>,
    /// Pool A: buy intermediate tokens using WSOL.
    /// CHECK: Pool PDA, owner, discriminator, mints and vault links are validated in the handler.
    #[account(mut, owner = PUMP_SWAP_PROGRAM_ID)]
    pub pool_a_state: UncheckedAccount<'info>,
    #[account(mut, token::mint = intermediate_mint, token::authority = pool_a_state)]
    pub pool_a_base_vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = wsol_mint, token::authority = pool_a_state)]
    pub pool_a_quote_vault: Account<'info, TokenAccount>,
    /// Pool B: sell intermediate tokens back to WSOL.
    /// CHECK: Pool PDA, owner, discriminator, mints and vault links are validated in the handler.
    #[account(mut, owner = PUMP_SWAP_PROGRAM_ID)]
    pub pool_b_state: UncheckedAccount<'info>,
    #[account(mut, token::mint = intermediate_mint, token::authority = pool_b_state)]
    pub pool_b_base_vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = wsol_mint, token::authority = pool_b_state)]
    pub pool_b_quote_vault: Account<'info, TokenAccount>,
}

#[derive(Accounts)]
pub struct GuardedRaydiumClmmRoundTrip<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, token::mint = base_mint, token::authority = payer)]
    pub base_token_account: Account<'info, TokenAccount>,
    #[account(mut, token::mint = intermediate_mint, token::authority = payer)]
    pub intermediate_token_account: Account<'info, TokenAccount>,
    #[account(address = WRAPPED_SOL_MINT)]
    pub base_mint: Account<'info, Mint>,
    #[account(constraint = intermediate_mint.key() != WRAPPED_SOL_MINT @ GuardError::SameTokenMint)]
    pub intermediate_mint: Account<'info, Mint>,

    /// CHECK: The handler validates the Raydium CLMM owner, discriminator, canonical PDA, mints, vaults and pool status before CPI.
    /// Pool A: WSOL -> intermediate. The pool's stored mint order determines CPI direction.
    #[account(mut, owner = RAYDIUM_CLMM_PROGRAM_ID)]
    pub pool_a_state: UncheckedAccount<'info>,
    /// CHECK: The handler validates this AMM config's owner, canonical PDA and relationship to pool A.
    #[account(owner = RAYDIUM_CLMM_PROGRAM_ID)]
    pub pool_a_amm_config: UncheckedAccount<'info>,
    /// CHECK: The handler validates this observation account's owner and the key linked from pool A.
    #[account(mut, owner = RAYDIUM_CLMM_PROGRAM_ID)]
    pub pool_a_observation_state: UncheckedAccount<'info>,
    #[account(mut, token::mint = base_mint, token::authority = pool_a_state)]
    pub pool_a_base_vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = intermediate_mint, token::authority = pool_a_state)]
    pub pool_a_intermediate_vault: Account<'info, TokenAccount>,

    /// CHECK: The handler validates the Raydium CLMM owner, discriminator, canonical PDA, mints, vaults and pool status before CPI.
    /// Pool B: intermediate -> WSOL.
    #[account(mut, owner = RAYDIUM_CLMM_PROGRAM_ID)]
    pub pool_b_state: UncheckedAccount<'info>,
    /// CHECK: The handler validates this AMM config's owner, canonical PDA and relationship to pool B.
    #[account(owner = RAYDIUM_CLMM_PROGRAM_ID)]
    pub pool_b_amm_config: UncheckedAccount<'info>,
    /// CHECK: The handler validates this observation account's owner and the key linked from pool B.
    #[account(mut, owner = RAYDIUM_CLMM_PROGRAM_ID)]
    pub pool_b_observation_state: UncheckedAccount<'info>,
    #[account(mut, token::mint = base_mint, token::authority = pool_b_state)]
    pub pool_b_base_vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = intermediate_mint, token::authority = pool_b_state)]
    pub pool_b_intermediate_vault: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
    /// CHECK: SwapV2 requires Token-2022 program even though this route rejects Token-2022 mints.
    #[account(address = TOKEN_2022_PROGRAM_ID)]
    pub token_program_2022: UncheckedAccount<'info>,
    /// CHECK: Canonical memo program.
    #[account(address = MEMO_PROGRAM_ID)]
    pub memo_program: UncheckedAccount<'info>,
    pub raydium_clmm_program: Program<'info, RaydiumClmm>,
}

#[derive(Accounts)]
pub struct GuardedClmmSwap<'info> {
    pub payer: Signer<'info>,
    #[account(mut, token::mint = input_vault_mint, token::authority = payer)]
    pub input_token_account: Account<'info, TokenAccount>,
    #[account(mut, token::mint = output_vault_mint, token::authority = payer)]
    pub output_token_account: Account<'info, TokenAccount>,
    /// Raydium CLMM vaults are controlled by the pool-state PDA.
    #[account(mut, token::mint = input_vault_mint, token::authority = pool_state)]
    pub input_vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = output_vault_mint, token::authority = pool_state)]
    pub output_vault: Account<'info, TokenAccount>,
    pub input_vault_mint: Account<'info, Mint>,
    pub output_vault_mint: Account<'info, Mint>,
    /// CHECK: pool owner, discriminator, config, mints, vaults and observation are checked below.
    #[account(mut, owner = RAYDIUM_CLMM_PROGRAM_ID)]
    pub pool_state: UncheckedAccount<'info>,
    /// CHECK: checked against the config key encoded in PoolState.
    #[account(owner = RAYDIUM_CLMM_PROGRAM_ID)]
    pub amm_config: UncheckedAccount<'info>,
    /// CHECK: checked against the observation key encoded in PoolState.
    #[account(mut, owner = RAYDIUM_CLMM_PROGRAM_ID)]
    pub observation_state: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    /// CHECK: fixed Token-2022 program required by SwapV2; this adapter only accepts classic SPL mints.
    #[account(address = TOKEN_2022_PROGRAM_ID)]
    pub token_program_2022: UncheckedAccount<'info>,
    /// CHECK: fixed memo program required by SwapV2.
    #[account(address = MEMO_PROGRAM_ID)]
    pub memo_program: UncheckedAccount<'info>,
    pub raydium_clmm_program: Program<'info, RaydiumClmm>,
}

#[derive(Accounts)]
pub struct GuardedMeteoraSwap<'info> {
    pub user: Signer<'info>,
    /// CHECK: The pool layout and linked accounts are validated by the adapter.
    #[account(mut, owner = METEORA_DLMM_PROGRAM_ID)]
    pub lb_pair: UncheckedAccount<'info>,
    /// CHECK: Optional bitmap extension; its PDA and pool association are checked when supplied.
    #[account(mut)]
    pub bin_array_bitmap_extension: Option<UncheckedAccount<'info>>,
    #[account(mut, token::mint = token_x_mint, token::authority = lb_pair)]
    pub reserve_x: Account<'info, TokenAccount>,
    #[account(mut, token::mint = token_y_mint, token::authority = lb_pair)]
    pub reserve_y: Account<'info, TokenAccount>,
    #[account(mut, token::mint = input_mint, token::authority = user)]
    pub user_token_in: Account<'info, TokenAccount>,
    #[account(mut, token::mint = output_mint, token::authority = user)]
    pub user_token_out: Account<'info, TokenAccount>,
    pub token_x_mint: Account<'info, Mint>,
    pub token_y_mint: Account<'info, Mint>,
    pub input_mint: Account<'info, Mint>,
    pub output_mint: Account<'info, Mint>,
    /// CHECK: Canonical oracle PDA and data are validated against the pool.
    #[account(mut, owner = METEORA_DLMM_PROGRAM_ID)]
    pub oracle: UncheckedAccount<'info>,
    #[account(mut, token::mint = input_mint)]
    pub host_fee_in: Option<Account<'info, TokenAccount>>,
    pub token_x_program: Program<'info, Token>,
    pub token_y_program: Program<'info, Token>,
    /// CHECK: Canonical event authority PDA.
    #[account(seeds = [b"__event_authority"], bump, seeds::program = METEORA_DLMM_PROGRAM_ID)]
    pub event_authority: UncheckedAccount<'info>,
    pub meteora_program: Program<'info, MeteoraDlmm>,
}
#[derive(Accounts)]
pub struct GuardedOrcaSwap<'info> {
    pub token_authority: Signer<'info>,
    pub token_program: Program<'info, Token>,
    /// CHECK: Pool owner, discriminator, mints, vaults and tick spacing are validated in the adapter.
    #[account(mut, owner = ORCA_WHIRLPOOL_PROGRAM_ID)]
    pub whirlpool: UncheckedAccount<'info>,
    #[account(mut, token::mint = token_mint_a, token::authority = token_authority)]
    pub token_owner_account_a: Account<'info, TokenAccount>,
    #[account(mut, token::mint = token_mint_a, token::authority = whirlpool)]
    pub token_vault_a: Account<'info, TokenAccount>,
    #[account(mut, token::mint = token_mint_b, token::authority = token_authority)]
    pub token_owner_account_b: Account<'info, TokenAccount>,
    #[account(mut, token::mint = token_mint_b, token::authority = whirlpool)]
    pub token_vault_b: Account<'info, TokenAccount>,
    pub token_mint_a: Account<'info, Mint>,
    pub token_mint_b: Account<'info, Mint>,
    /// CHECK: Fixed-size tick array owner, discriminator, pool and PDA are checked.
    #[account(mut, owner = ORCA_WHIRLPOOL_PROGRAM_ID)]
    pub tick_array_0: UncheckedAccount<'info>,
    /// CHECK: Fixed-size tick array owner, discriminator, pool and PDA are checked.
    #[account(mut, owner = ORCA_WHIRLPOOL_PROGRAM_ID)]
    pub tick_array_1: UncheckedAccount<'info>,
    /// CHECK: Fixed-size tick array owner, discriminator, pool and PDA are checked.
    #[account(mut, owner = ORCA_WHIRLPOOL_PROGRAM_ID)]
    pub tick_array_2: UncheckedAccount<'info>,
    /// CHECK: Oracle address is derived from the Whirlpool PDA; legacy pools may not initialize it.
    #[account(mut, seeds = [b"oracle", whirlpool.key().as_ref()], bump, seeds::program = ORCA_WHIRLPOOL_PROGRAM_ID)]
    pub oracle: UncheckedAccount<'info>,
    pub orca_program: Program<'info, OrcaWhirlpool>,
}
#[derive(Accounts)]
pub struct GuardedMeteoraOrcaRoundTrip<'info> {
    pub payer: Signer<'info>,
    #[account(mut, token::mint = base_mint, token::authority = payer)]
    pub base_token_account: Account<'info, TokenAccount>,
    #[account(mut, token::mint = intermediate_mint, token::authority = payer)]
    pub intermediate_token_account: Account<'info, TokenAccount>,
    #[account(address = WRAPPED_SOL_MINT)]
    pub base_mint: Account<'info, Mint>,
    #[account(constraint = intermediate_mint.key() != WRAPPED_SOL_MINT @ GuardError::SameTokenMint)]
    pub intermediate_mint: Account<'info, Mint>,
    /// CHECK: Meteora pool state is decoded and linked accounts are validated in the handler.
    #[account(mut, owner = METEORA_DLMM_PROGRAM_ID)]
    pub meteora_lb_pair: UncheckedAccount<'info>,
    /// CHECK: Optional extension PDA and pool association are validated when present.
    #[account(mut)]
    pub meteora_bitmap_extension: Option<UncheckedAccount<'info>>,
    #[account(mut, token::mint = meteora_token_x_mint, token::authority = meteora_lb_pair)]
    pub meteora_reserve_x: Account<'info, TokenAccount>,
    #[account(mut, token::mint = meteora_token_y_mint, token::authority = meteora_lb_pair)]
    pub meteora_reserve_y: Account<'info, TokenAccount>,
    pub meteora_token_x_mint: Account<'info, Mint>,
    pub meteora_token_y_mint: Account<'info, Mint>,
    /// CHECK: Meteora oracle PDA and account data are validated against the pool.
    #[account(mut, owner = METEORA_DLMM_PROGRAM_ID)]
    pub meteora_oracle: UncheckedAccount<'info>,
    pub meteora_token_x_program: Program<'info, Token>,
    pub meteora_token_y_program: Program<'info, Token>,
    /// CHECK: Meteora event authority PDA.
    #[account(seeds = [b"__event_authority"], bump, seeds::program = METEORA_DLMM_PROGRAM_ID)]
    pub meteora_event_authority: UncheckedAccount<'info>,
    pub meteora_program: Program<'info, MeteoraDlmm>,
    /// CHECK: Orca Whirlpool state and linked accounts are validated in the handler.
    #[account(mut, owner = ORCA_WHIRLPOOL_PROGRAM_ID)]
    pub orca_whirlpool: UncheckedAccount<'info>,
    pub orca_token_mint_a: Account<'info, Mint>,
    pub orca_token_mint_b: Account<'info, Mint>,
    #[account(mut, token::mint = orca_token_mint_a, token::authority = orca_whirlpool)]
    pub orca_token_vault_a: Account<'info, TokenAccount>,
    #[account(mut, token::mint = orca_token_mint_b, token::authority = orca_whirlpool)]
    pub orca_token_vault_b: Account<'info, TokenAccount>,
    /// CHECK: Fixed tick-array accounts are validated against the Orca pool and canonical PDA.
    #[account(mut, owner = ORCA_WHIRLPOOL_PROGRAM_ID)]
    pub orca_tick_array_0: UncheckedAccount<'info>,
    /// CHECK: Fixed tick-array accounts are validated against the Orca pool and canonical PDA.
    #[account(mut, owner = ORCA_WHIRLPOOL_PROGRAM_ID)]
    pub orca_tick_array_1: UncheckedAccount<'info>,
    /// CHECK: Fixed tick-array accounts are validated against the Orca pool and canonical PDA.
    #[account(mut, owner = ORCA_WHIRLPOOL_PROGRAM_ID)]
    pub orca_tick_array_2: UncheckedAccount<'info>,
    /// CHECK: Canonical Orca oracle PDA.
    #[account(mut, seeds = [b"oracle", orca_whirlpool.key().as_ref()], bump, seeds::program = ORCA_WHIRLPOOL_PROGRAM_ID)]
    pub orca_oracle: UncheckedAccount<'info>,
    pub orca_token_program: Program<'info, Token>,
    pub orca_program: Program<'info, OrcaWhirlpool>,
}
#[derive(Accounts)]
pub struct WrapNativeSol<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// Existing WSOL account; native SOL is deposited here before SyncNative.
    #[account(
        mut,
        token::mint = wsol_mint,
        token::authority = payer
    )]
    pub wsol_account: Account<'info, TokenAccount>,
    #[account(address = WRAPPED_SOL_MINT)]
    pub wsol_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct UnwrapNativeSol<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// Closing a native WSOL account returns its wrapped SOL and rent reserve.
    #[account(
        mut,
        token::mint = wsol_mint,
        token::authority = payer
    )]
    pub wsol_account: Account<'info, TokenAccount>,
    #[account(address = WRAPPED_SOL_MINT)]
    pub wsol_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct BeginCheck<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    pub output_account: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = authority,
        space = 8 + ProfitSnapshot::INIT_SPACE,
        seeds = [b"snapshot", authority.key().as_ref(), output_account.key().as_ref()],
        bump
    )]
    pub snapshot: Account<'info, ProfitSnapshot>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct VerifyProfit<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    pub output_account: Account<'info, TokenAccount>,
    #[account(
        mut,
        close = authority,
        seeds = [b"snapshot", authority.key().as_ref(), output_account.key().as_ref()],
        bump,
        has_one = authority @ GuardError::WrongAuthority,
        constraint = snapshot.output_account == output_account.key() @ GuardError::WrongOutputAccount
    )]
    pub snapshot: Account<'info, ProfitSnapshot>,
}

#[account]
#[derive(InitSpace)]
pub struct ProfitSnapshot {
    pub authority: Pubkey,
    pub output_account: Pubkey,
    pub output_mint: Pubkey,
    pub start_amount: u64,
}

#[error_code]
pub enum GuardError {
    #[msg("Profit floor must be greater than zero.")]
    ZeroProfitFloor,
    #[msg("Input amount must be greater than zero.")]
    ZeroInputAmount,
    #[msg("Minimum output must be greater than zero.")]
    ZeroMinimumOutput,
    #[msg("Minimum round-trip return must be greater than zero.")]
    ZeroMinimumReturn,
    #[msg("The first leg did not produce the required intermediate amount.")]
    IntermediateFloorNotMet,
    #[msg("The first leg produced zero intermediate tokens.")]
    ZeroIntermediateOutput,
    #[msg("The intermediate token balance was not restored to its pre-route value.")]
    IntermediateBalanceNotRestored,
    #[msg("Input and output token accounts must differ.")]
    SameTokenAccount,
    #[msg("Input and output token mints must differ.")]
    SameTokenMint,
    #[msg("The two legs must use distinct Raydium CPMM pools.")]
    SamePool,
    #[msg("The output token account is not owned by the signing authority.")]
    WrongTokenOwner,
    #[msg("The supplied authority does not own this snapshot.")]
    WrongAuthority,
    #[msg("The output token account does not match the recorded account.")]
    WrongOutputAccount,
    #[msg("The output mint changed after the snapshot.")]
    WrongOutputMint,
    #[msg("The requested balance threshold overflowed u64.")]
    AmountOverflow,
    #[msg("The post-swap output balance did not meet the minimum profit floor.")]
    ProfitFloorNotMet,
    #[msg("A Raydium CPMM pool, config, vault, mint, token program, authority, or observation relationship is invalid.")]
    InvalidCpmmAccount,
    #[msg(
        "A PumpSwap pool, GlobalConfig, mint, vault, PDA or pool mode is invalid or unsupported."
    )]
    InvalidPumpSwapAccount,
    #[msg("The Pump Fees fee_config account is not the canonical PumpSwap fee configuration.")]
    InvalidPumpSwapFeeConfig,
    #[msg("The PumpSwap user-volume accumulator PDA or account data is invalid.")]
    InvalidPumpSwapUserVolumeAccumulator,
    #[msg("The PumpSwap buyback recipient is not a canonical WSOL ATA in GlobalConfig.")]
    InvalidPumpSwapBuybackRecipient,
    #[msg("A Raydium CLMM account failed owner, discriminator, mint, vault, config, or observation validation.")]
    InvalidClmmAccount,
    #[msg("Raydium CLMM tick arrays or bitmap extension are invalid or incorrectly ordered.")]
    InvalidClmmTickArrays,
    #[msg("A Meteora DLMM pool, reserve, mint, oracle, or owner relationship is invalid.")]
    InvalidMeteoraAccount,
    #[msg("The Meteora DLMM pool is disabled for swaps.")]
    MeteoraPoolDisabled,
    #[msg("This Meteora adapter supports classic SPL Token pools only.")]
    MeteoraToken2022Unsupported,
    #[msg(
        "The Meteora bin-array bitmap extension is invalid or missing for an extended bin index."
    )]
    InvalidMeteoraBitmap,
    #[msg("Meteora bin arrays are invalid, unordered, or do not match the active pool range.")]
    InvalidMeteoraBinArrays,
    #[msg("The Orca Whirlpool pool, mint, vault, oracle, or owner relationship is invalid.")]
    InvalidOrcaAccount,
    #[msg(
        "An Orca fixed tick array has an invalid owner, discriminator, pool, start index, or PDA."
    )]
    InvalidOrcaTickArray,
}

/// Computes the minimum acceptable post-swap output balance.
fn required_balance(start_amount: u64, min_profit: u64) -> Result<u64> {
    require!(min_profit > 0, GuardError::ZeroProfitFloor);
    start_amount
        .checked_add(min_profit)
        .ok_or_else(|| error!(GuardError::AmountOverflow))
}

/// Computes the minimum final WSOL balance after reserving caller-supplied
/// upper bounds for transaction network fees, priority fees, and Jito tips.
/// These are not runtime-measured fees: off-chain policy must set conservative
/// budgets, and rent/other costs remain outside this calculation.
fn required_balance_with_cost_budgets(
    start_amount: u64,
    min_net_profit: u64,
    network_fee_budget: u64,
    priority_fee_budget: u64,
    jito_tip_budget: u64,
) -> Result<u64> {
    require!(min_net_profit > 0, GuardError::ZeroProfitFloor);
    start_amount
        .checked_add(min_net_profit)
        .and_then(|v| v.checked_add(network_fee_budget))
        .and_then(|v| v.checked_add(priority_fee_budget))
        .and_then(|v| v.checked_add(jito_tip_budget))
        .ok_or_else(|| error!(GuardError::AmountOverflow))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn required_balance_adds_the_profit_floor() {
        assert_eq!(required_balance(1_000, 25).unwrap(), 1_025);
    }

    #[test]
    fn required_balance_rejects_zero_profit_floor() {
        assert!(required_balance(1_000, 0).is_err());
    }

    #[test]
    fn required_balance_rejects_integer_overflow() {
        assert!(required_balance(u64::MAX, 1).is_err());
    }

    #[test]
    fn cost_budgets_are_added_to_the_net_profit_floor() {
        assert_eq!(
            required_balance_with_cost_budgets(1_000, 50, 5, 10, 15).unwrap(),
            1_080
        );
    }

    #[test]
    fn cost_budget_sum_rejects_overflow() {
        assert!(required_balance_with_cost_budgets(u64::MAX - 10, 5, 5, 1, 0).is_err());
    }

    #[test]
    fn raydium_cpi_program_id_matches_selected_cluster() {
        #[cfg(feature = "devnet")]
        let expected = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
        #[cfg(not(feature = "devnet"))]
        let expected = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
        assert_eq!(RAYDIUM_CPMM_PROGRAM_ID.to_string(), expected);
    }

    #[test]
    fn pumpswap_pool_pda_matches_offchain_seed_order() {
        let creator = Pubkey::new_from_array([7u8; 32]);
        let base_mint = Pubkey::new_from_array([1u8; 32]);
        let quote_mint = Pubkey::new_from_array([3u8; 32]);
        let index = 42u16.to_le_bytes();
        let (pool, bump) = Pubkey::find_program_address(
            &[
                b"pool",
                &index,
                creator.as_ref(),
                base_mint.as_ref(),
                quote_mint.as_ref(),
            ],
            &PUMP_SWAP_PROGRAM_ID,
        );
        assert_eq!(
            pool.to_string(),
            "EDyNKgFBm55JjR9eQe8ZjSf189zt3LZ1xXzrKY5pfX61"
        );
        assert_eq!(bump, 255);
    }

    #[test]
    fn round_trip_base_asset_is_wrapped_sol() {
        assert_eq!(
            WRAPPED_SOL_MINT.to_string(),
            "So11111111111111111111111111111111111111112"
        );
    }

    #[test]
    fn meteora_bitmap_extension_uses_signed_array_index_mapping() {
        let mut bitmap = vec![0u8; METEORA_BITMAP_LEN];
        bitmap[40] |= 1;
        bitmap[808] |= 1;
        bitmap[40 + 11 * 64 + 63] |= 1 << 7;
        bitmap[808 + 11 * 64 + 63] |= 1 << 7;
        assert!(meteora_extension_bit_is_set(&bitmap, 512).unwrap());
        assert!(meteora_extension_bit_is_set(&bitmap, -513).unwrap());
        assert!(meteora_extension_bit_is_set(&bitmap, 6_655).unwrap());
        assert!(meteora_extension_bit_is_set(&bitmap, -6_656).unwrap());
        assert!(!meteora_extension_bit_is_set(&bitmap, 513).unwrap());
        assert!(!meteora_extension_bit_is_set(&bitmap, -514).unwrap());
        assert!(meteora_extension_bit_is_set(&bitmap, 6_656).is_err());
        assert!(meteora_extension_bit_is_set(&bitmap, -6_657).is_err());
    }

    #[test]
    fn mixed_route_order_has_two_explicit_venue_orders() {
        assert_ne!(
            MixedRouteOrder::MeteoraThenOrca,
            MixedRouteOrder::OrcaThenMeteora
        );
    }
    #[test]
    fn raydium_swap_instruction_data_has_pinned_discriminator_and_amounts() {
        let data = swap_base_input_instruction_data(0x0102, 0x0304);
        assert_eq!(
            &data[..8],
            &[0x8f, 0xbe, 0x5a, 0xda, 0xc4, 0x1e, 0x33, 0xde]
        );
        assert_eq!(&data[8..16], &0x0102u64.to_le_bytes());
        assert_eq!(&data[16..24], &0x0304u64.to_le_bytes());
        assert_eq!(data.len(), 24);
    }

    #[test]
    fn cpmm_pool_pda_uses_config_then_canonical_mint_seed_order() {
        let config = Pubkey::new_unique();
        let mint_0 = Pubkey::new_unique();
        let mint_1 = Pubkey::new_unique();
        let actual = derive_cpmm_pool_address(&config, &mint_0, &mint_1);
        let expected = Pubkey::find_program_address(
            &[b"pool", config.as_ref(), mint_0.as_ref(), mint_1.as_ref()],
            &RAYDIUM_CPMM_PROGRAM_ID,
        )
        .0;
        assert_eq!(actual, expected);
        assert_ne!(
            actual,
            Pubkey::find_program_address(
                &[b"pool", config.as_ref(), mint_1.as_ref(), mint_0.as_ref()],
                &RAYDIUM_CPMM_PROGRAM_ID,
            )
            .0
        );
    }

    #[test]
    fn cpmm_pool_state_decoder_reads_protocol_link_fields() {
        let keys = [
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            Pubkey::new_unique(),
        ];
        let mut data = vec![0u8; CPMM_POOL_STATE_LEN];
        data[..8].copy_from_slice(&CPMM_POOL_STATE_DISCRIMINATOR);
        for (offset, key) in [
            (8usize, keys[0]),
            (72, keys[1]),
            (104, keys[2]),
            (168, keys[3]),
            (200, keys[4]),
            (232, keys[5]),
            (264, keys[6]),
            (296, keys[7]),
        ] {
            data[offset..offset + 32].copy_from_slice(key.as_ref());
        }
        data[328] = 17;
        data[329] = 0;

        let state = decode_cpmm_pool_state(&data).unwrap();
        assert_eq!(state.amm_config, keys[0]);
        assert_eq!(state.token_0_vault, keys[1]);
        assert_eq!(state.token_1_vault, keys[2]);
        assert_eq!(state.token_0_mint, keys[3]);
        assert_eq!(state.token_1_mint, keys[4]);
        assert_eq!(state.token_0_program, keys[5]);
        assert_eq!(state.token_1_program, keys[6]);
        assert_eq!(state.observation_key, keys[7]);
        assert_eq!(state.auth_bump, 17);
        assert_eq!(state.status, 0);
    }

    #[test]
    fn cpmm_pool_state_decoder_rejects_wrong_size_and_discriminator() {
        assert!(decode_cpmm_pool_state(&vec![0u8; CPMM_POOL_STATE_LEN - 1]).is_err());
        let mut data = vec![0u8; CPMM_POOL_STATE_LEN];
        assert!(decode_cpmm_pool_state(&data).is_err());
        data[..8].copy_from_slice(&CPMM_POOL_STATE_DISCRIMINATOR);
        assert!(decode_cpmm_pool_state(&data).is_ok());
        data[0] ^= 0xff;
        assert!(decode_cpmm_pool_state(&data).is_err());
    }
}

#[test]
fn pumpswap_pool_state_decoder_reads_pda_and_swap_accounts() {
    let creator = Pubkey::new_unique();
    let base_mint = Pubkey::new_unique();
    let quote_mint = WRAPPED_SOL_MINT;
    let base_vault = Pubkey::new_unique();
    let quote_vault = Pubkey::new_unique();
    let mut data = vec![0u8; 287];
    data[..8].copy_from_slice(&PUMP_SWAP_POOL_DISCRIMINATOR);
    data[8] = 7;
    data[9..11].copy_from_slice(&42u16.to_le_bytes());
    data[11..43].copy_from_slice(creator.as_ref());
    data[43..75].copy_from_slice(base_mint.as_ref());
    data[75..107].copy_from_slice(quote_mint.as_ref());
    data[139..171].copy_from_slice(base_vault.as_ref());
    data[171..203].copy_from_slice(quote_vault.as_ref());
    data[245..261].copy_from_slice(&(-500i128).to_le_bytes());
    data[261..269].copy_from_slice(&0u64.to_le_bytes());
    let state = decode_pumpswap_pool_state(&data).unwrap();
    assert_eq!(state.bump, 7);
    assert_eq!(state.index, 42);
    assert_eq!(state.creator, creator);
    assert_eq!(state.base_mint, base_mint);
    assert_eq!(state.quote_mint, quote_mint);
    assert_eq!(state.base_vault, base_vault);
    assert_eq!(state.quote_vault, quote_vault);
    assert_eq!(state.virtual_quote_reserves, -500);
    assert_eq!(state.creator_fee_bps, 0);
    assert!(!state.cashback_coin && !state.holder_reward);
}

#[test]
fn pumpswap_pool_state_decoder_rejects_wrong_discriminator_and_truncated_data() {
    assert!(decode_pumpswap_pool_state(&vec![0u8; 244]).is_err());
    let mut data = vec![0u8; 261];
    assert!(decode_pumpswap_pool_state(&data).is_err());
    data[..8].copy_from_slice(&PUMP_SWAP_POOL_DISCRIMINATOR);
    assert!(decode_pumpswap_pool_state(&data).is_ok());
}

#[test]
fn pumpswap_simulation_return_data_encodes_exact_balance_deltas_and_cost_budgets() {
    let data = pumpswap_simulation_return_data(100, 90, 1_000, 1_120, 5, 5, 100, 5, 10, 15);
    assert_eq!(&data[..8], &PUMP_SWAP_SIMULATION_RETURN_DISCRIMINATOR);
    assert_eq!(data[8], 1);
    let values: Vec<u64> = data[9..]
        .chunks_exact(8)
        .map(|chunk| u64::from_le_bytes(chunk.try_into().unwrap()))
        .collect();
    assert_eq!(values, vec![100, 90, 1_000, 1_120, 5, 5, 100, 5, 10, 15]);
    assert_eq!(data.len(), 89);
}

#[test]
fn pumpswap_v2_instruction_data_uses_official_idl_discriminators() {
    let buy = pumpswap_buy_exact_quote_in_v2_data(123, 456);
    assert_eq!(&buy[..8], &[194, 171, 28, 70, 104, 77, 91, 47]);
    assert_eq!(&buy[8..16], &123u64.to_le_bytes());
    assert_eq!(&buy[16..24], &456u64.to_le_bytes());
    let sell = pumpswap_sell_v2_data(456, 789);
    assert_eq!(&sell[..8], &[93, 246, 130, 60, 231, 233, 64, 178]);
    assert_eq!(&sell[8..16], &456u64.to_le_bytes());
    assert_eq!(&sell[16..24], &789u64.to_le_bytes());
}

#[test]
fn pumpswap_pool_state_decoder_defaults_missing_appended_fields() {
    let mut data = vec![0u8; 245];
    data[..8].copy_from_slice(&PUMP_SWAP_POOL_DISCRIMINATOR);
    data[9..11].copy_from_slice(&7u16.to_le_bytes());
    data[244] = 0;
    let state = decode_pumpswap_pool_state(&data).unwrap();
    assert_eq!(state.index, 7);
    assert_eq!(state.virtual_quote_reserves, 0);
    assert_eq!(state.creator_fee_bps, 0);
    assert!(!state.cashback_coin);
    assert!(!state.holder_reward);
}

#[cfg(test)]
mod raydium_clmm_swap_abi_tests {
    use super::{raydium_clmm_swap_v2_data, CLMM_SWAP_V2_DISCRIMINATOR};

    #[test]
    fn swap_v2_instruction_data_matches_pinned_anchor_abi() {
        let amount = 123_456u64;
        let minimum_out = 98_765u64;
        let sqrt_limit = 1_234_567_890_123u128;
        let data = raydium_clmm_swap_v2_data(amount, minimum_out, sqrt_limit, true);
        assert_eq!(data.len(), 41);
        assert_eq!(&data[..8], &CLMM_SWAP_V2_DISCRIMINATOR);
        assert_eq!(&data[8..16], &amount.to_le_bytes());
        assert_eq!(&data[16..24], &minimum_out.to_le_bytes());
        assert_eq!(&data[24..40], &sqrt_limit.to_le_bytes());
        assert_eq!(data[40], 1);
    }

    #[test]
    fn swap_v2_can_encode_exact_output_mode_without_changing_layout() {
        let data = raydium_clmm_swap_v2_data(7, 9, 11, false);
        assert_eq!(data.len(), 41);
        assert_eq!(data[40], 0);
    }
}

#[cfg(test)]
mod raydium_clmm_tick_order_tests {
    use super::{
        validate_clmm_tick_array_order, CLMM_POOL_CURRENT_TICK_OFFSET, CLMM_POOL_STATUS_OFFSET,
        CLMM_POOL_SWAP_DISABLED_MASK, CLMM_POOL_TICK_SPACING_OFFSET,
    };

    #[test]
    fn allows_seven_tick_arrays_with_or_without_bitmap_extension() {
        assert_eq!(
            super::validate_clmm_remaining_account_count(7, false).unwrap(),
            7
        );
        assert_eq!(
            super::validate_clmm_remaining_account_count(8, true).unwrap(),
            7
        );
    }

    #[test]
    fn rejects_empty_or_oversized_clmm_tick_array_windows() {
        assert!(super::validate_clmm_remaining_account_count(0, false).is_err());
        assert!(super::validate_clmm_remaining_account_count(1, true).is_err());
        assert!(super::validate_clmm_remaining_account_count(8, false).is_err());
        assert!(super::validate_clmm_remaining_account_count(9, true).is_err());
    }

    #[test]
    fn packed_pool_offsets_and_swap_disabled_bit_match_upstream_layout() {
        assert_eq!(CLMM_POOL_TICK_SPACING_OFFSET, 235);
        assert_eq!(CLMM_POOL_CURRENT_TICK_OFFSET, 269);
        assert_eq!(CLMM_POOL_STATUS_OFFSET, 389);
        assert_eq!(CLMM_POOL_SWAP_DISABLED_MASK, 0b0001_0000);
    }

    #[test]
    fn zero_for_one_accepts_active_or_lower_initialized_arrays_in_descending_order() {
        assert!(validate_clmm_tick_array_order(&[0, -600, -1_200], 0, true).is_ok());
        assert!(validate_clmm_tick_array_order(&[-600, -1_200], 0, true).is_ok());
    }

    #[test]
    fn one_for_zero_accepts_active_or_higher_initialized_arrays_in_ascending_order() {
        assert!(validate_clmm_tick_array_order(&[0, 600, 1_200], 0, false).is_ok());
        assert!(validate_clmm_tick_array_order(&[600, 1_200], 0, false).is_ok());
    }

    #[test]
    fn rejects_tick_arrays_on_the_wrong_side_of_the_active_array() {
        assert!(validate_clmm_tick_array_order(&[600], 0, true).is_err());
        assert!(validate_clmm_tick_array_order(&[-600], 0, false).is_err());
    }

    #[test]
    fn rejects_duplicate_or_reversed_tick_array_order() {
        assert!(validate_clmm_tick_array_order(&[0, 0], 0, true).is_err());
        assert!(validate_clmm_tick_array_order(&[0, -1_200, -600], 0, true).is_err());
        assert!(validate_clmm_tick_array_order(&[0, 0], 0, false).is_err());
        assert!(validate_clmm_tick_array_order(&[0, 1_200, 600], 0, false).is_err());
    }

    #[test]
    fn rejects_empty_tick_array_lists() {
        assert!(validate_clmm_tick_array_order(&[], 0, true).is_err());
    }
}

#[cfg(test)]
mod deployment_id_tests {
    use super::RAYDIUM_CLMM_PROGRAM_ID;

    #[cfg(feature = "devnet")]
    #[test]
    fn raydium_clmm_uses_the_devnet_program_id() {
        assert_eq!(
            RAYDIUM_CLMM_PROGRAM_ID.to_string(),
            "DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH"
        );
    }

    #[cfg(not(feature = "devnet"))]
    #[test]
    fn raydium_clmm_uses_the_mainnet_program_id() {
        assert_eq!(
            RAYDIUM_CLMM_PROGRAM_ID.to_string(),
            "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK"
        );
    }
}

#[cfg(test)]
mod meteora_bin_array_direction_tests {
    use super::{
        meteora_bin_array_direction_matches, meteora_bin_array_index_is_in_swap_direction,
    };

    #[test]
    fn x_to_y_allows_active_or_lower_first_array() {
        assert!(meteora_bin_array_index_is_in_swap_direction(4, 4, true));
        assert!(meteora_bin_array_index_is_in_swap_direction(4, 2, true));
        assert!(!meteora_bin_array_index_is_in_swap_direction(4, 5, true));
    }

    #[test]
    fn y_to_x_allows_active_or_higher_first_array() {
        assert!(meteora_bin_array_index_is_in_swap_direction(-2, -2, false));
        assert!(meteora_bin_array_index_is_in_swap_direction(-2, 0, false));
        assert!(!meteora_bin_array_index_is_in_swap_direction(-2, -3, false));
    }

    #[test]
    fn x_to_y_requires_descending_following_bin_array_indexes() {
        assert!(meteora_bin_array_direction_matches(4, 3, true));
        assert!(!meteora_bin_array_direction_matches(3, 4, true));
        assert!(!meteora_bin_array_direction_matches(3, 3, true));
    }

    #[test]
    fn y_to_x_requires_ascending_following_bin_array_indexes() {
        assert!(meteora_bin_array_direction_matches(-2, -1, false));
        assert!(!meteora_bin_array_direction_matches(-1, -2, false));
        assert!(!meteora_bin_array_direction_matches(1, 1, false));
    }
}

#[cfg(test)]
mod orca_fixed_tick_array_layout_tests {
    use super::{
        clmm_remaining_group_bounds, raydium_clmm_swap_v2_data, CLMM_SWAP_V2_DISCRIMINATOR,
        ORCA_TICK_ARRAY_LEN, ORCA_TICK_ARRAY_WHIRLPOOL_OFFSET,
    };

    #[test]
    fn fixed_tick_array_size_and_pool_offset_match_upstream_layout() {
        assert_eq!(ORCA_TICK_ARRAY_WHIRLPOOL_OFFSET, 9_956);
        assert_eq!(ORCA_TICK_ARRAY_LEN, 9_988);
    }
    #[test]
    fn clmm_two_leg_remaining_account_groups_are_disjoint_and_complete() {
        assert_eq!(clmm_remaining_group_bounds(6, 3).unwrap(), (0, 3, 3, 6));
        assert_eq!(clmm_remaining_group_bounds(16, 8).unwrap(), (0, 8, 8, 16));
        assert!(clmm_remaining_group_bounds(8, 0).is_err());
        assert!(clmm_remaining_group_bounds(8, 8).is_err());
        assert!(clmm_remaining_group_bounds(17, 9).is_err());
        assert!(clmm_remaining_group_bounds(17, 8).is_err());
    }

    #[test]
    fn clmm_two_leg_swap_v2_data_is_exact_input_and_41_bytes() {
        let data = raydium_clmm_swap_v2_data(0x0102, 0x0304, 0x0506, true);
        assert_eq!(&data[..8], &CLMM_SWAP_V2_DISCRIMINATOR);
        assert_eq!(&data[8..16], &0x0102u64.to_le_bytes());
        assert_eq!(&data[16..24], &0x0304u64.to_le_bytes());
        assert_eq!(&data[24..40], &0x0506u128.to_le_bytes());
        assert_eq!(data[40], 1);
        assert_eq!(data.len(), 41);
    }
}

#[cfg(test)]
mod raydium_clmm_simulation_return_tests {
    use super::raydium_clmm_simulation_return_data;

    #[test]
    fn clmm_simulation_return_data_has_distinct_tag_and_ten_u64_values() {
        let data = raydium_clmm_simulation_return_data(100, 90, 1_000, 1_120, 5, 5, 100, 5, 10, 15);
        assert_eq!(&data[..8], b"APXCLM01");
        assert_eq!(data[8], 1);
        let values: Vec<u64> = data[9..]
            .chunks_exact(8)
            .map(|chunk| u64::from_le_bytes(chunk.try_into().unwrap()))
            .collect();
        assert_eq!(values, vec![100, 90, 1_000, 1_120, 5, 5, 100, 5, 10, 15]);
        assert_eq!(data.len(), 89);
    }
}
