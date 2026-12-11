use anchor_lang::{
    solana_program::{
        account_info::AccountInfo,
        entrypoint::ProgramResult,
        instruction::{AccountMeta, Instruction},
        program::{invoke, invoke_signed},
        program_error::ProgramError,
        program_option::COption,
        program_pack::Pack,
        pubkey::Pubkey,
        system_program,
    },
    InstructionData, ToAccountMetas,
};
use anchor_spl::token::spl_token;
use solana_program_test::{processor, ProgramTest, ProgramTestContext};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};

use solana_sdk::{
    account::Account as SolanaAccount,
    signature::{Keypair, Signer},
    transaction::Transaction,
};

use apexco_profit_guard::{
    MixedRouteOrder, METEORA_BIN_ARRAY_DISCRIMINATOR, METEORA_BITMAP_DISCRIMINATOR,
    METEORA_DLMM_PROGRAM_ID, METEORA_LB_PAIR_DISCRIMINATOR, METEORA_ORACLE_DISCRIMINATOR,
    ORCA_TICK_ARRAY_DISCRIMINATOR, ORCA_TICK_ARRAY_LEN, ORCA_WHIRLPOOL_DISCRIMINATOR,
    ORCA_WHIRLPOOL_PROGRAM_ID, WRAPPED_SOL_MINT,
};

#[derive(Clone, Copy)]
enum FixtureFault {
    None,
    BadPoolDiscriminator,
    BadBinArrayAddress,
    BadOrcaTickArrayAddress,
    BadMeteoraReservePda,
    BadOrcaWhirlpoolPda,
}

static LOCAL_VALIDATOR_TEST_LOCK: Mutex<()> = Mutex::new(());
static FAIL_METEORA_CPI: AtomicBool = AtomicBool::new(false);

struct Fixtures {
    authority: Keypair,
    base_token: Pubkey,
    intermediate_token: Pubkey,
    intermediate_mint: Pubkey,
    lb_pair: Pubkey,
    bin_array: Pubkey,
    bitmap_extension: Pubkey,
    meteora_reserve_x: Pubkey,
    meteora_reserve_y: Pubkey,
    orca_whirlpool: Pubkey,
    orca_vault_a: Pubkey,
    orca_vault_b: Pubkey,
    orca_tick_array_0: Pubkey,
    orca_tick_array_1: Pubkey,
    orca_tick_array_2: Pubkey,
    orca_tick_array_1_up: Pubkey,
    orca_tick_array_2_up: Pubkey,
}

fn raw_account(owner: Pubkey, data: Vec<u8>) -> SolanaAccount {
    SolanaAccount {
        lamports: 1_000_000_000,
        data,
        owner,
        executable: false,
        rent_epoch: 0,
    }
}

fn mint_account(authority: Pubkey) -> SolanaAccount {
    let mint = spl_token::state::Mint {
        mint_authority: COption::Some(authority),
        supply: 1_000_000,
        decimals: 9,
        is_initialized: true,
        freeze_authority: COption::None,
    };
    let mut data = vec![0; spl_token::state::Mint::LEN];
    spl_token::state::Mint::pack(mint, &mut data).unwrap();
    raw_account(spl_token::ID, data)
}

fn token_account(mint: Pubkey, authority: Pubkey, amount: u64) -> SolanaAccount {
    let token = spl_token::state::Account {
        mint,
        owner: authority,
        amount,
        delegate: COption::None,
        state: spl_token::state::AccountState::Initialized,
        is_native: COption::None,
        delegated_amount: 0,
        close_authority: COption::None,
    };
    let mut data = vec![0; spl_token::state::Account::LEN];
    spl_token::state::Account::pack(token, &mut data).unwrap();
    raw_account(spl_token::ID, data)
}

fn write_key(data: &mut [u8], offset: usize, key: Pubkey) {
    data[offset..offset + 32].copy_from_slice(key.as_ref());
}

fn transfer_tokens<'info>(
    token_program: &AccountInfo<'info>,
    source: &AccountInfo<'info>,
    destination: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    amount: u64,
) -> ProgramResult {
    let ix = spl_token::instruction::transfer(
        token_program.key,
        source.key,
        destination.key,
        authority.key,
        &[],
        amount,
    )?;
    invoke(
        &ix,
        &[source.clone(), destination.clone(), authority.clone()],
    )
}

fn transfer_tokens_signed<'info>(
    token_program: &AccountInfo<'info>,
    source: &AccountInfo<'info>,
    destination: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    amount: u64,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    let ix = spl_token::instruction::transfer(
        token_program.key,
        source.key,
        destination.key,
        authority.key,
        &[],
        amount,
    )?;
    invoke_signed(
        &ix,
        &[source.clone(), destination.clone(), authority.clone()],
        &[signer_seeds],
    )
}

// Minimal test-only SPL Token transfer processor. Token-account layout and
// authority checks are retained; this keeps the test independent of live DEX code.
fn mock_token_program(
    _program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() != 9 || data[0] != 3 || accounts.len() < 3 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let amount = u64::from_le_bytes(data[1..9].try_into().unwrap());
    if !accounts[2].is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let source_owner = {
        let source_data = accounts[0].try_borrow_data()?;
        Pubkey::new_from_array(source_data[32..64].try_into().unwrap())
    };
    if source_owner != *accounts[2].key {
        return Err(ProgramError::IllegalOwner);
    }
    let mut source_data = accounts[0].try_borrow_mut_data()?;
    let mut destination_data = accounts[1].try_borrow_mut_data()?;
    let source_amount = u64::from_le_bytes(source_data[64..72].try_into().unwrap());
    let destination_amount = u64::from_le_bytes(destination_data[64..72].try_into().unwrap());
    let new_source = source_amount
        .checked_sub(amount)
        .ok_or(ProgramError::InsufficientFunds)?;
    let new_destination = destination_amount
        .checked_add(amount)
        .ok_or(ProgramError::InvalidArgument)?;
    source_data[64..72].copy_from_slice(&new_source.to_le_bytes());
    destination_data[64..72].copy_from_slice(&new_destination.to_le_bytes());
    Ok(())
}

fn read_token_mint(account: &AccountInfo) -> Result<Pubkey, ProgramError> {
    let data = account.try_borrow_data()?;
    let bytes: [u8; 32] = data
        .get(0..32)
        .ok_or(ProgramError::InvalidAccountData)?
        .try_into()
        .map_err(|_| ProgramError::InvalidAccountData)?;
    Ok(Pubkey::new_from_array(bytes))
}

fn mock_meteora(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if FAIL_METEORA_CPI.swap(false, Ordering::SeqCst) {
        return Err(ProgramError::Custom(78));
    }
    if data.len() != 24 || accounts.len() < 15 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let amount_in = u64::from_le_bytes(data[8..16].try_into().unwrap());
    let amount_out = u64::from_le_bytes(data[16..24].try_into().unwrap());
    let input_mint = read_token_mint(&accounts[4])?;
    let token_x_mint = *accounts[6].key;
    let (vault_in, vault_out) = if input_mint == token_x_mint {
        (&accounts[2], &accounts[3])
    } else {
        (&accounts[3], &accounts[2])
    };
    transfer_tokens(
        &accounts[11],
        &accounts[4],
        vault_in,
        &accounts[10],
        amount_in,
    )?;
    let (_, lb_pair_bump) = Pubkey::find_program_address(&[b"mock_lb_pair"], program_id);
    let bump_seed = [lb_pair_bump];
    transfer_tokens_signed(
        &accounts[11],
        vault_out,
        &accounts[5],
        &accounts[0],
        amount_out,
        &[b"mock_lb_pair", &bump_seed],
    )
}

fn mock_orca(_program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 42 || accounts.len() < 11 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let sqrt_price_limit = u128::from_le_bytes(data[24..40].try_into().unwrap());
    if sqrt_price_limit == 1 {
        return Err(ProgramError::Custom(77));
    }
    let amount_in = u64::from_le_bytes(data[8..16].try_into().unwrap());
    let amount_out = u64::from_le_bytes(data[16..24].try_into().unwrap());
    let a_to_b = data[41] == 1;
    let (user_in, vault_in, user_out, vault_out) = if a_to_b {
        (&accounts[3], &accounts[4], &accounts[5], &accounts[6])
    } else {
        (&accounts[5], &accounts[6], &accounts[3], &accounts[4])
    };
    transfer_tokens(&accounts[0], user_in, vault_in, &accounts[1], amount_in)?;
    let whirlpool_data = accounts[2].try_borrow_data()?;
    if whirlpool_data.len() != 653 {
        return Err(ProgramError::InvalidAccountData);
    }
    let config: [u8; 32] = whirlpool_data[8..40].try_into().unwrap();
    let mint_a: [u8; 32] = whirlpool_data[101..133].try_into().unwrap();
    let mint_b: [u8; 32] = whirlpool_data[181..213].try_into().unwrap();
    let fee_seed: [u8; 2] = whirlpool_data[43..45].try_into().unwrap();
    let bump = [whirlpool_data[40]];
    drop(whirlpool_data);
    let signer_seeds: &[&[u8]] = &[b"whirlpool", &config, &mint_a, &mint_b, &fee_seed, &bump];
    transfer_tokens_signed(
        &accounts[0],
        vault_out,
        user_out,
        &accounts[2],
        amount_out,
        signer_seeds,
    )
}

// Anchor 1.2's generated entrypoint ties the three outer borrows together;
// ProgramTest's processor callback exposes them independently. The entrypoint
// is synchronous and does not retain these references beyond this call.
fn anchor_entrypoint_for_program_test<'a, 'b, 'c, 'd>(
    program_id: &'a Pubkey,
    accounts: &'b [AccountInfo<'c>],
    data: &'d [u8],
) -> ProgramResult {
    let program_id: &'static Pubkey = unsafe { std::mem::transmute(program_id) };
    let accounts: &'static [AccountInfo<'static>] = unsafe { std::mem::transmute(accounts) };
    let data: &'static [u8] = unsafe { std::mem::transmute(data) };
    apexco_profit_guard::entry(program_id, accounts, data)
}
async fn setup(fault: FixtureFault) -> (ProgramTestContext, Fixtures) {
    let mut test = ProgramTest::new(
        "apexco_profit_guard",
        apexco_profit_guard::ID,
        processor!(anchor_entrypoint_for_program_test),
    );
    test.add_program(
        "mock_spl_token",
        spl_token::ID,
        processor!(mock_token_program),
    );
    test.add_program(
        "meteora_mock",
        METEORA_DLMM_PROGRAM_ID,
        processor!(mock_meteora),
    );
    test.add_program(
        "orca_mock",
        ORCA_WHIRLPOOL_PROGRAM_ID,
        processor!(mock_orca),
    );

    let authority = Keypair::new();
    let payer = authority.pubkey();
    test.add_account(payer, raw_account(system_program::ID, vec![]));
    let base_mint = WRAPPED_SOL_MINT;
    let intermediate_mint = Pubkey::new_unique();
    let base_token = Pubkey::new_unique();
    let intermediate_token = Pubkey::new_unique();
    let (lb_pair, _) = Pubkey::find_program_address(&[b"mock_lb_pair"], &METEORA_DLMM_PROGRAM_ID);
    let canonical_reserve_x = Pubkey::find_program_address(
        &[lb_pair.as_ref(), WRAPPED_SOL_MINT.as_ref()],
        &METEORA_DLMM_PROGRAM_ID,
    )
    .0;
    let meteora_reserve_x = if matches!(fault, FixtureFault::BadMeteoraReservePda) {
        Pubkey::new_unique()
    } else {
        canonical_reserve_x
    };
    let meteora_reserve_y = Pubkey::find_program_address(
        &[lb_pair.as_ref(), intermediate_mint.as_ref()],
        &METEORA_DLMM_PROGRAM_ID,
    )
    .0;
    let orca_vault_a = Pubkey::new_unique();
    let orca_vault_b = Pubkey::new_unique();
    let whirlpools_config = Pubkey::new_unique();
    let fee_tier_index_seed = [0u8; 2];
    let (canonical_orca_whirlpool, orca_bump) = Pubkey::find_program_address(
        &[
            b"whirlpool",
            whirlpools_config.as_ref(),
            intermediate_mint.as_ref(),
            WRAPPED_SOL_MINT.as_ref(),
            &fee_tier_index_seed,
        ],
        &ORCA_WHIRLPOOL_PROGRAM_ID,
    );
    let orca_whirlpool = if matches!(fault, FixtureFault::BadOrcaWhirlpoolPda) {
        Pubkey::new_unique()
    } else {
        canonical_orca_whirlpool
    };

    test.add_account(base_mint, mint_account(payer));
    test.add_account(intermediate_mint, mint_account(payer));
    test.add_account(base_token, token_account(base_mint, payer, 1_000));
    test.add_account(
        intermediate_token,
        token_account(intermediate_mint, payer, 0),
    );
    test.add_account(meteora_reserve_x, token_account(base_mint, lb_pair, 10_000));
    test.add_account(
        meteora_reserve_y,
        token_account(intermediate_mint, lb_pair, 10_000),
    );
    test.add_account(
        orca_vault_a,
        token_account(intermediate_mint, orca_whirlpool, 10_000),
    );
    test.add_account(
        orca_vault_b,
        token_account(base_mint, orca_whirlpool, 10_000),
    );

    let meteora_oracle =
        Pubkey::find_program_address(&[b"oracle", lb_pair.as_ref()], &METEORA_DLMM_PROGRAM_ID).0;
    let event_authority =
        Pubkey::find_program_address(&[b"__event_authority"], &METEORA_DLMM_PROGRAM_ID).0;
    let mut lb_data = vec![0u8; 904];
    lb_data[..8].copy_from_slice(&METEORA_LB_PAIR_DISCRIMINATOR);
    lb_data[76..80].copy_from_slice(&0i32.to_le_bytes());
    lb_data[82] = 0;
    write_key(&mut lb_data, 88, base_mint);
    write_key(&mut lb_data, 120, intermediate_mint);
    write_key(&mut lb_data, 152, meteora_reserve_x);
    write_key(&mut lb_data, 184, meteora_reserve_y);
    write_key(&mut lb_data, 552, meteora_oracle);
    lb_data[584 + 64] |= 1;
    lb_data[880] = 0;
    lb_data[881] = 0;
    if matches!(fault, FixtureFault::BadPoolDiscriminator) {
        lb_data[0] ^= 0xff;
    }
    test.add_account(lb_pair, raw_account(METEORA_DLMM_PROGRAM_ID, lb_data));
    // Meteora oracle includes a metadata header followed by a dynamic observation buffer.
    let mut oracle_data = vec![0u8; 128];
    oracle_data[..8].copy_from_slice(&METEORA_ORACLE_DISCRIMINATOR);
    test.add_account(
        meteora_oracle,
        raw_account(METEORA_DLMM_PROGRAM_ID, oracle_data),
    );
    test.add_account(event_authority, raw_account(system_program::ID, vec![]));
    let bitmap_extension =
        Pubkey::find_program_address(&[b"bitmap", lb_pair.as_ref()], &METEORA_DLMM_PROGRAM_ID).0;
    let mut bitmap_data = vec![0u8; 1_576];
    bitmap_data[..8].copy_from_slice(&METEORA_BITMAP_DISCRIMINATOR);
    write_key(&mut bitmap_data, 8, lb_pair);
    test.add_account(
        bitmap_extension,
        raw_account(METEORA_DLMM_PROGRAM_ID, bitmap_data),
    );

    let bin_index = 0i64;
    let canonical_bin_array = Pubkey::find_program_address(
        &[b"bin_array", lb_pair.as_ref(), &bin_index.to_le_bytes()],
        &METEORA_DLMM_PROGRAM_ID,
    )
    .0;
    let bin_array = if matches!(fault, FixtureFault::BadBinArrayAddress) {
        Pubkey::new_unique()
    } else {
        canonical_bin_array
    };
    let mut bin_data = vec![0u8; 10_136];
    bin_data[..8].copy_from_slice(&METEORA_BIN_ARRAY_DISCRIMINATOR);
    bin_data[8..16].copy_from_slice(&bin_index.to_le_bytes());
    write_key(&mut bin_data, 24, lb_pair);
    test.add_account(bin_array, raw_account(METEORA_DLMM_PROGRAM_ID, bin_data));

    let orca_oracle = Pubkey::find_program_address(
        &[b"oracle", orca_whirlpool.as_ref()],
        &ORCA_WHIRLPOOL_PROGRAM_ID,
    )
    .0;
    let mut whirlpool_data = vec![0u8; 653];
    whirlpool_data[..8].copy_from_slice(&ORCA_WHIRLPOOL_DISCRIMINATOR);
    write_key(&mut whirlpool_data, 8, whirlpools_config);
    whirlpool_data[40] = orca_bump;
    whirlpool_data[41..43].copy_from_slice(&1u16.to_le_bytes());
    whirlpool_data[43..45].copy_from_slice(&fee_tier_index_seed);
    whirlpool_data[81..85].copy_from_slice(&0i32.to_le_bytes());
    write_key(&mut whirlpool_data, 101, intermediate_mint);
    write_key(&mut whirlpool_data, 133, orca_vault_a);
    write_key(&mut whirlpool_data, 181, base_mint);
    write_key(&mut whirlpool_data, 213, orca_vault_b);
    test.add_account(
        orca_whirlpool,
        raw_account(ORCA_WHIRLPOOL_PROGRAM_ID, whirlpool_data),
    );
    test.add_account(orca_oracle, raw_account(system_program::ID, vec![]));

    let mut tick_arrays = Vec::new();
    for start in [0i32, -88i32, -176i32, 88i32, 176i32] {
        let start_string = start.to_string();
        let canonical_tick_array = Pubkey::find_program_address(
            &[
                b"tick_array",
                orca_whirlpool.as_ref(),
                start_string.as_bytes(),
            ],
            &ORCA_WHIRLPOOL_PROGRAM_ID,
        )
        .0;
        let tick_array = if start == -88 && matches!(fault, FixtureFault::BadOrcaTickArrayAddress) {
            Pubkey::new_unique()
        } else {
            canonical_tick_array
        };
        let mut tick_data = vec![0u8; ORCA_TICK_ARRAY_LEN];
        tick_data[..8].copy_from_slice(&ORCA_TICK_ARRAY_DISCRIMINATOR);
        tick_data[8..12].copy_from_slice(&start.to_le_bytes());
        write_key(&mut tick_data, 9_956, orca_whirlpool);
        test.add_account(
            tick_array,
            raw_account(ORCA_WHIRLPOOL_PROGRAM_ID, tick_data),
        );
        tick_arrays.push(tick_array);
    }

    let context = test.start_with_context().await;
    (
        context,
        Fixtures {
            authority,
            base_token,
            intermediate_token,
            intermediate_mint,
            lb_pair,
            bin_array,
            bitmap_extension,
            meteora_reserve_x,
            meteora_reserve_y,
            orca_whirlpool,
            orca_vault_a,
            orca_vault_b,
            orca_tick_array_0: tick_arrays[0],
            orca_tick_array_1: tick_arrays[1],
            orca_tick_array_2: tick_arrays[2],
            orca_tick_array_1_up: tick_arrays[3],
            orca_tick_array_2_up: tick_arrays[4],
        },
    )
}

fn round_trip_instruction(
    fixtures: &Fixtures,
    order: MixedRouteOrder,
    fail_second_leg: bool,
) -> Instruction {
    let payer = fixtures.authority.pubkey();
    let base_mint = WRAPPED_SOL_MINT;
    let meteora_oracle = Pubkey::find_program_address(
        &[b"oracle", fixtures.lb_pair.as_ref()],
        &METEORA_DLMM_PROGRAM_ID,
    )
    .0;
    let event_authority =
        Pubkey::find_program_address(&[b"__event_authority"], &METEORA_DLMM_PROGRAM_ID).0;
    let orca_oracle = Pubkey::find_program_address(
        &[b"oracle", fixtures.orca_whirlpool.as_ref()],
        &ORCA_WHIRLPOOL_PROGRAM_ID,
    )
    .0;
    let (orca_tick_array_1, orca_tick_array_2) = match order {
        MixedRouteOrder::MeteoraThenOrca => {
            (fixtures.orca_tick_array_1, fixtures.orca_tick_array_2)
        }
        MixedRouteOrder::OrcaThenMeteora => {
            (fixtures.orca_tick_array_1_up, fixtures.orca_tick_array_2_up)
        }
    };
    let accounts = apexco_profit_guard::accounts::GuardedMeteoraOrcaRoundTrip {
        payer,
        base_token_account: fixtures.base_token,
        intermediate_token_account: fixtures.intermediate_token,
        base_mint,
        intermediate_mint: fixtures.intermediate_mint,
        meteora_lb_pair: fixtures.lb_pair,
        meteora_bitmap_extension: Some(fixtures.bitmap_extension),
        meteora_reserve_x: fixtures.meteora_reserve_x,
        meteora_reserve_y: fixtures.meteora_reserve_y,
        meteora_token_x_mint: base_mint,
        meteora_token_y_mint: fixtures.intermediate_mint,
        meteora_oracle,
        meteora_token_x_program: spl_token::ID,
        meteora_token_y_program: spl_token::ID,
        meteora_event_authority: event_authority,
        meteora_program: METEORA_DLMM_PROGRAM_ID,
        orca_whirlpool: fixtures.orca_whirlpool,
        orca_token_mint_a: fixtures.intermediate_mint,
        orca_token_mint_b: base_mint,
        orca_token_vault_a: fixtures.orca_vault_a,
        orca_token_vault_b: fixtures.orca_vault_b,
        orca_tick_array_0: fixtures.orca_tick_array_0,
        orca_tick_array_1,
        orca_tick_array_2,
        orca_oracle,
        orca_token_program: spl_token::ID,
        orca_program: ORCA_WHIRLPOOL_PROGRAM_ID,
    };
    let mut metas = accounts.to_account_metas(None);
    metas.push(AccountMeta::new(fixtures.bin_array, false));
    let data = apexco_profit_guard::instruction::GuardedMeteoraOrcaRoundTrip {
        order,
        amount_in: 100,
        minimum_intermediate_out: 120,
        minimum_return: 110,
        sqrt_price_limit: if fail_second_leg && order == MixedRouteOrder::MeteoraThenOrca {
            1
        } else {
            0
        },
        min_net_profit_lamports: 10,
        network_fee_budget_lamports: 0,
        priority_fee_budget_lamports: 0,
        jito_tip_budget_lamports: 0,
    }
    .data();
    Instruction {
        program_id: apexco_profit_guard::ID,
        accounts: metas,
        data,
    }
}

async fn token_amount(context: &mut ProgramTestContext, address: Pubkey) -> u64 {
    let account = context
        .banks_client
        .get_account(address)
        .await
        .unwrap()
        .unwrap();
    spl_token::state::Account::unpack(&account.data)
        .unwrap()
        .amount
}

async fn send_round_trip(
    context: &mut ProgramTestContext,
    fixtures: &Fixtures,
    order: MixedRouteOrder,
    fail_second_leg: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    if fail_second_leg && order == MixedRouteOrder::OrcaThenMeteora {
        FAIL_METEORA_CPI.store(true, Ordering::SeqCst);
    }
    let ix = round_trip_instruction(fixtures, order, fail_second_leg);
    let blockhash = context.banks_client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&context.payer.pubkey()),
        &[&context.payer, &fixtures.authority],
        blockhash,
    );
    let result = context.banks_client.process_transaction(tx).await;
    FAIL_METEORA_CPI.store(false, Ordering::SeqCst);
    result?;
    Ok(())
}

#[tokio::test]
async fn local_validator_executes_meteora_orca_round_trip_and_checks_net_profit() {
    let _guard = LOCAL_VALIDATOR_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (mut context, fixtures) = setup(FixtureFault::None).await;
    let meteora_oracle = Pubkey::find_program_address(
        &[b"oracle", fixtures.lb_pair.as_ref()],
        &METEORA_DLMM_PROGRAM_ID,
    )
    .0;
    let orca_oracle = Pubkey::find_program_address(
        &[b"oracle", fixtures.orca_whirlpool.as_ref()],
        &ORCA_WHIRLPOOL_PROGRAM_ID,
    )
    .0;
    assert_ne!(meteora_oracle, orca_oracle);
    let oracle_account = context
        .banks_client
        .get_account(meteora_oracle)
        .await
        .unwrap()
        .expect("Meteora oracle fixture account must exist");
    assert_eq!(
        oracle_account.data.len(),
        128,
        "Meteora oracle fixture data length"
    );
    assert_eq!(
        &oracle_account.data[..8],
        &METEORA_ORACLE_DISCRIMINATOR,
        "Meteora oracle fixture discriminator"
    );
    send_round_trip(
        &mut context,
        &fixtures,
        MixedRouteOrder::MeteoraThenOrca,
        false,
    )
    .await
    .unwrap();
    assert_eq!(token_amount(&mut context, fixtures.base_token).await, 1_010);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_token).await,
        0
    );
}

#[tokio::test]
async fn local_validator_executes_reverse_orca_meteora_order() {
    let _guard = LOCAL_VALIDATOR_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (mut context, fixtures) = setup(FixtureFault::None).await;
    send_round_trip(
        &mut context,
        &fixtures,
        MixedRouteOrder::OrcaThenMeteora,
        false,
    )
    .await
    .unwrap();
    assert_eq!(token_amount(&mut context, fixtures.base_token).await, 1_010);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_token).await,
        0
    );
}
#[tokio::test]
async fn local_validator_rolls_back_first_leg_when_second_meteora_cpi_fails() {
    let _guard = LOCAL_VALIDATOR_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (mut context, fixtures) = setup(FixtureFault::None).await;
    assert!(send_round_trip(
        &mut context,
        &fixtures,
        MixedRouteOrder::OrcaThenMeteora,
        true
    )
    .await
    .is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_token).await, 1_000);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_token).await,
        0
    );
}

#[tokio::test]
async fn local_validator_rejects_noncanonical_meteora_reserve_pda() {
    let _guard = LOCAL_VALIDATOR_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (mut context, fixtures) = setup(FixtureFault::BadMeteoraReservePda).await;
    assert!(send_round_trip(
        &mut context,
        &fixtures,
        MixedRouteOrder::MeteoraThenOrca,
        false,
    )
    .await
    .is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_token).await, 1_000);
}

#[tokio::test]
async fn local_validator_rejects_noncanonical_orca_whirlpool_pda() {
    let _guard = LOCAL_VALIDATOR_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (mut context, fixtures) = setup(FixtureFault::BadOrcaWhirlpoolPda).await;
    assert!(send_round_trip(
        &mut context,
        &fixtures,
        MixedRouteOrder::MeteoraThenOrca,
        false,
    )
    .await
    .is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_token).await, 1_000);
}

#[tokio::test]
async fn local_validator_rejects_wrong_orca_tick_array_pda() {
    let _guard = LOCAL_VALIDATOR_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (mut context, fixtures) = setup(FixtureFault::BadOrcaTickArrayAddress).await;
    assert!(send_round_trip(
        &mut context,
        &fixtures,
        MixedRouteOrder::MeteoraThenOrca,
        false,
    )
    .await
    .is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_token).await, 1_000);
}
#[tokio::test]
async fn local_validator_rolls_back_first_leg_when_second_dex_cpi_fails() {
    let _guard = LOCAL_VALIDATOR_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (mut context, fixtures) = setup(FixtureFault::None).await;
    assert!(send_round_trip(
        &mut context,
        &fixtures,
        MixedRouteOrder::MeteoraThenOrca,
        true
    )
    .await
    .is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_token).await, 1_000);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_token).await,
        0
    );
}

#[tokio::test]
async fn local_validator_rejects_invalid_meteora_pool_and_bin_array_accounts() {
    let _guard = LOCAL_VALIDATOR_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (mut bad_pool_context, bad_pool) = setup(FixtureFault::BadPoolDiscriminator).await;
    assert!(send_round_trip(
        &mut bad_pool_context,
        &bad_pool,
        MixedRouteOrder::MeteoraThenOrca,
        false
    )
    .await
    .is_err());
    assert_eq!(
        token_amount(&mut bad_pool_context, bad_pool.base_token).await,
        1_000
    );

    let (mut bad_bin_context, bad_bin) = setup(FixtureFault::BadBinArrayAddress).await;
    assert!(send_round_trip(
        &mut bad_bin_context,
        &bad_bin,
        MixedRouteOrder::MeteoraThenOrca,
        false
    )
    .await
    .is_err());
    assert_eq!(
        token_amount(&mut bad_bin_context, bad_bin.base_token).await,
        1_000
    );
}
