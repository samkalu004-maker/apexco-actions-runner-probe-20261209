use anchor_lang::{
    solana_program::{
        account_info::AccountInfo, entrypoint::ProgramResult, program_error::ProgramError,
        program_option::COption, program_pack::Pack, pubkey::Pubkey, system_program,
    },
    InstructionData, ToAccountMetas,
};
use solana_program_test::{processor, ProgramTest, ProgramTestContext};
use solana_sdk::{account::Account as SolanaAccount, signature::Signer, transaction::Transaction};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    Mutex,
};

use apexco_profit_guard::{
    accounts, instruction, CLMM_BITMAP_DISCRIMINATOR, CLMM_POOL_STATE_DISCRIMINATOR,
    CLMM_SWAP_V2_DISCRIMINATOR, CLMM_TICK_ARRAY_DISCRIMINATOR, MEMO_PROGRAM_ID,
    RAYDIUM_CLMM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, WRAPPED_SOL_MINT,
};

static FAIL_SECOND_CLMM_CPI: AtomicBool = AtomicBool::new(false);
static CLMM_CPI_COUNT: AtomicUsize = AtomicUsize::new(0);
static LAST_CLMM_SELL_INPUT: AtomicU64 = AtomicU64::new(0);
static TEST_LOCK: Mutex<()> = Mutex::new(());

fn raw_account(owner: Pubkey, data: Vec<u8>) -> SolanaAccount {
    SolanaAccount {
        lamports: 1_000_000_000,
        data,
        owner,
        executable: false,
        rent_epoch: 0,
    }
}

fn executable_account() -> SolanaAccount {
    SolanaAccount {
        lamports: 1,
        data: vec![],
        owner: "BPFLoader2111111111111111111111111111111111"
            .parse()
            .unwrap(),
        executable: true,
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

fn raw_swap_transfer(
    source: &AccountInfo,
    destination: &AccountInfo,
    amount_in: u64,
    amount_out: u64,
) -> ProgramResult {
    let mut source_data = source.try_borrow_mut_data()?;
    let mut destination_data = destination.try_borrow_mut_data()?;
    let source_amount = u64::from_le_bytes(source_data[64..72].try_into().unwrap());
    let destination_amount = u64::from_le_bytes(destination_data[64..72].try_into().unwrap());
    let next_source = source_amount
        .checked_sub(amount_in)
        .ok_or(ProgramError::InsufficientFunds)?;
    let next_destination = destination_amount
        .checked_add(amount_out)
        .ok_or(ProgramError::InvalidArgument)?;
    source_data[64..72].copy_from_slice(&next_source.to_le_bytes());
    destination_data[64..72].copy_from_slice(&next_destination.to_le_bytes());
    Ok(())
}

fn mock_raydium_clmm(_program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != 41 || data[..8] != CLMM_SWAP_V2_DISCRIMINATOR || accounts.len() < 15 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let call_index = CLMM_CPI_COUNT.fetch_add(1, Ordering::SeqCst);
    if call_index == 1 && FAIL_SECOND_CLMM_CPI.load(Ordering::SeqCst) {
        return Err(ProgramError::Custom(77));
    }
    let amount_in = u64::from_le_bytes(data[8..16].try_into().unwrap());
    let amount_out = u64::from_le_bytes(data[16..24].try_into().unwrap());
    if call_index == 1 {
        LAST_CLMM_SELL_INPUT.store(amount_in, Ordering::SeqCst);
    }
    raw_swap_transfer(&accounts[3], &accounts[4], amount_in, amount_out)
}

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

#[derive(Clone)]
struct PoolFixture {
    state: Pubkey,
    config: Pubkey,
    observation: Pubkey,
    base_vault: Pubkey,
    intermediate_vault: Pubkey,
    bitmap: Pubkey,
    tick_array: Pubkey,
}

struct Fixtures {
    base_mint: Pubkey,
    intermediate_mint: Pubkey,
    base_user: Pubkey,
    intermediate_user: Pubkey,
    authority: solana_sdk::signature::Keypair,
    pool_a: PoolFixture,
    pool_b: PoolFixture,
}

fn add_pool(test: &mut ProgramTest, base_mint: Pubkey, intermediate_mint: Pubkey) -> PoolFixture {
    let config = Pubkey::new_unique();
    let observation = Pubkey::new_unique();
    let base_vault = Pubkey::new_unique();
    let intermediate_vault = Pubkey::new_unique();
    let (state, bump) = Pubkey::find_program_address(
        &[
            b"pool",
            config.as_ref(),
            base_mint.as_ref(),
            intermediate_mint.as_ref(),
        ],
        &RAYDIUM_CLMM_PROGRAM_ID,
    );
    let mut pool_data = vec![0u8; 1_544];
    pool_data[..8].copy_from_slice(&CLMM_POOL_STATE_DISCRIMINATOR);
    pool_data[8] = bump;
    write_key(&mut pool_data, 9, config);
    write_key(&mut pool_data, 73, base_mint);
    write_key(&mut pool_data, 105, intermediate_mint);
    write_key(&mut pool_data, 137, base_vault);
    write_key(&mut pool_data, 169, intermediate_vault);
    write_key(&mut pool_data, 201, observation);
    pool_data[235..237].copy_from_slice(&1u16.to_le_bytes());
    pool_data[269..273].copy_from_slice(&0i32.to_le_bytes());
    pool_data[389] = 0;
    test.add_account(state, raw_account(RAYDIUM_CLMM_PROGRAM_ID, pool_data));
    test.add_account(config, raw_account(RAYDIUM_CLMM_PROGRAM_ID, vec![0; 256]));
    test.add_account(
        observation,
        raw_account(RAYDIUM_CLMM_PROGRAM_ID, vec![0; 256]),
    );
    test.add_account(base_vault, token_account(base_mint, state, 1_000_000));
    test.add_account(
        intermediate_vault,
        token_account(intermediate_mint, state, 1_000_000),
    );

    let bitmap = Pubkey::find_program_address(
        &[b"pool_tick_array_bitmap_extension", state.as_ref()],
        &RAYDIUM_CLMM_PROGRAM_ID,
    )
    .0;
    let mut bitmap_data = vec![0u8; 1_832];
    bitmap_data[..8].copy_from_slice(&CLMM_BITMAP_DISCRIMINATOR);
    write_key(&mut bitmap_data, 8, state);
    test.add_account(bitmap, raw_account(RAYDIUM_CLMM_PROGRAM_ID, bitmap_data));

    let start_tick = 0i32;
    let (tick_array, _) = Pubkey::find_program_address(
        &[b"tick_array", state.as_ref(), &start_tick.to_be_bytes()],
        &RAYDIUM_CLMM_PROGRAM_ID,
    );
    let mut tick_data = vec![0u8; 10_240];
    tick_data[..8].copy_from_slice(&CLMM_TICK_ARRAY_DISCRIMINATOR);
    write_key(&mut tick_data, 8, state);
    tick_data[40..44].copy_from_slice(&start_tick.to_le_bytes());
    test.add_account(tick_array, raw_account(RAYDIUM_CLMM_PROGRAM_ID, tick_data));

    PoolFixture {
        state,
        config,
        observation,
        base_vault,
        intermediate_vault,
        bitmap,
        tick_array,
    }
}

async fn setup() -> (ProgramTestContext, Fixtures) {
    setup_with_intermediate_balance(0).await
}

async fn setup_with_intermediate_balance(
    initial_intermediate_balance: u64,
) -> (ProgramTestContext, Fixtures) {
    let mut test = ProgramTest::new(
        "apexco_profit_guard",
        apexco_profit_guard::ID,
        processor!(anchor_entrypoint_for_program_test),
    );
    test.add_program(
        "raydium_clmm_mock",
        RAYDIUM_CLMM_PROGRAM_ID,
        processor!(mock_raydium_clmm),
    );
    test.add_program(
        "spl_token",
        spl_token::ID,
        processor!(spl_token::processor::Processor::process),
    );
    test.add_account(TOKEN_2022_PROGRAM_ID, executable_account());
    test.add_account(MEMO_PROGRAM_ID, executable_account());

    let authority = solana_sdk::signature::Keypair::new();
    let payer = authority.pubkey();
    test.add_account(payer, raw_account(system_program::ID, vec![]));
    let base_mint = WRAPPED_SOL_MINT;
    let intermediate_mint = Pubkey::new_unique();
    let base_user = Pubkey::new_unique();
    let intermediate_user = Pubkey::new_unique();
    test.add_account(base_mint, mint_account(payer));
    test.add_account(intermediate_mint, mint_account(payer));
    test.add_account(base_user, token_account(base_mint, payer, 1_000));
    test.add_account(
        intermediate_user,
        token_account(intermediate_mint, payer, initial_intermediate_balance),
    );

    let pool_a = add_pool(&mut test, base_mint, intermediate_mint);
    let pool_b = add_pool(&mut test, base_mint, intermediate_mint);
    (
        test.start_with_context().await,
        Fixtures {
            base_mint,
            intermediate_mint,
            base_user,
            intermediate_user,
            authority,
            pool_a,
            pool_b,
        },
    )
}

fn round_trip_ix(
    fixtures: &Fixtures,
    payer: Pubkey,
    min_profit: u64,
) -> anchor_lang::solana_program::instruction::Instruction {
    let accounts = accounts::GuardedRaydiumClmmRoundTrip {
        payer,
        base_token_account: fixtures.base_user,
        intermediate_token_account: fixtures.intermediate_user,
        base_mint: fixtures.base_mint,
        intermediate_mint: fixtures.intermediate_mint,
        pool_a_state: fixtures.pool_a.state,
        pool_a_amm_config: fixtures.pool_a.config,
        pool_a_observation_state: fixtures.pool_a.observation,
        pool_a_base_vault: fixtures.pool_a.base_vault,
        pool_a_intermediate_vault: fixtures.pool_a.intermediate_vault,
        pool_b_state: fixtures.pool_b.state,
        pool_b_amm_config: fixtures.pool_b.config,
        pool_b_observation_state: fixtures.pool_b.observation,
        pool_b_base_vault: fixtures.pool_b.base_vault,
        pool_b_intermediate_vault: fixtures.pool_b.intermediate_vault,
        token_program: spl_token::ID,
        token_program_2022: TOKEN_2022_PROGRAM_ID,
        memo_program: MEMO_PROGRAM_ID,
        raydium_clmm_program: RAYDIUM_CLMM_PROGRAM_ID,
    };
    let mut metas = accounts.to_account_metas(None);
    metas.extend([
        anchor_lang::solana_program::instruction::AccountMeta::new(fixtures.pool_a.bitmap, false),
        anchor_lang::solana_program::instruction::AccountMeta::new(
            fixtures.pool_a.tick_array,
            false,
        ),
        anchor_lang::solana_program::instruction::AccountMeta::new(fixtures.pool_b.bitmap, false),
        anchor_lang::solana_program::instruction::AccountMeta::new(
            fixtures.pool_b.tick_array,
            false,
        ),
    ]);
    let data = instruction::GuardedRaydiumClmmRoundTrip {
        amount_in: 100,
        minimum_intermediate_out: 120,
        minimum_return: 110,
        sqrt_price_limit_a: 0,
        sqrt_price_limit_b: 0,
        first_leg_remaining_count: 2,
        min_net_profit_lamports: min_profit,
        network_fee_budget_lamports: 0,
        priority_fee_budget_lamports: 0,
        jito_tip_budget_lamports: 0,
    }
    .data();
    anchor_lang::solana_program::instruction::Instruction {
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

async fn send(
    context: &mut ProgramTestContext,
    fixtures: &Fixtures,
    min_profit: u64,
    fail_second: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    FAIL_SECOND_CLMM_CPI.store(fail_second, Ordering::SeqCst);
    CLMM_CPI_COUNT.store(0, Ordering::SeqCst);
    LAST_CLMM_SELL_INPUT.store(0, Ordering::SeqCst);
    let ix = round_trip_ix(fixtures, fixtures.authority.pubkey(), min_profit);
    let blockhash = context.banks_client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&context.payer.pubkey()),
        &[&context.payer, &fixtures.authority],
        blockhash,
    );
    let result = context.banks_client.process_transaction(tx).await;
    FAIL_SECOND_CLMM_CPI.store(false, Ordering::SeqCst);
    result?;
    Ok(())
}

#[tokio::test]
async fn local_validator_executes_two_clmm_swaps_with_separate_bitmap_groups() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (mut context, fixtures) = setup().await;
    send(&mut context, &fixtures, 10, false).await.unwrap();
    assert_eq!(token_amount(&mut context, fixtures.base_user).await, 1_010);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_user).await,
        0
    );
}

#[tokio::test]
async fn local_validator_sell_spends_only_first_leg_delta_and_preserves_existing_tokens() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (mut context, fixtures) = setup_with_intermediate_balance(55).await;
    send(&mut context, &fixtures, 10, false).await.unwrap();
    assert_eq!(LAST_CLMM_SELL_INPUT.load(Ordering::SeqCst), 120);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_user).await,
        55
    );
    assert_eq!(token_amount(&mut context, fixtures.base_user).await, 1_010);
}

#[tokio::test]
async fn local_validator_rejects_wrong_intermediate_mint() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (mut context, fixtures) = setup().await;
    let mut ix = round_trip_ix(&fixtures, fixtures.authority.pubkey(), 10);
    ix.accounts[4].pubkey = WRAPPED_SOL_MINT;
    let blockhash = context.banks_client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&context.payer.pubkey()),
        &[&context.payer, &fixtures.authority],
        blockhash,
    );
    assert!(context.banks_client.process_transaction(tx).await.is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_user).await, 1_000);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_user).await,
        0
    );
}

#[tokio::test]
async fn local_validator_rejects_pool_a_vault_from_pool_b() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (mut context, fixtures) = setup().await;
    let mut ix = round_trip_ix(&fixtures, fixtures.authority.pubkey(), 10);
    ix.accounts[8].pubkey = fixtures.pool_b.base_vault;
    let blockhash = context.banks_client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&context.payer.pubkey()),
        &[&context.payer, &fixtures.authority],
        blockhash,
    );
    assert!(context.banks_client.process_transaction(tx).await.is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_user).await, 1_000);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_user).await,
        0
    );
}

#[tokio::test]
async fn local_validator_rejects_insufficient_user_input_balance() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (mut context, fixtures) = setup().await;
    let mut ix = round_trip_ix(&fixtures, fixtures.authority.pubkey(), 10);
    ix.data[8..16].copy_from_slice(&2_000u64.to_le_bytes());
    let blockhash = context.banks_client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&context.payer.pubkey()),
        &[&context.payer, &fixtures.authority],
        blockhash,
    );
    assert!(context.banks_client.process_transaction(tx).await.is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_user).await, 1_000);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_user).await,
        0
    );
}

#[tokio::test]
async fn local_validator_rolls_back_first_clmm_swap_when_second_cpi_fails() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (mut context, fixtures) = setup().await;
    assert!(send(&mut context, &fixtures, 10, true).await.is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_user).await, 1_000);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_user).await,
        0
    );
}

#[tokio::test]
async fn local_validator_rolls_back_both_clmm_swaps_when_net_profit_floor_fails() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (mut context, fixtures) = setup().await;
    assert!(send(&mut context, &fixtures, 20, false).await.is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_user).await, 1_000);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_user).await,
        0
    );
}

#[tokio::test]
async fn local_validator_rejects_pool_a_tick_array_reused_for_pool_b() {
    let _guard = TEST_LOCK.lock().unwrap();
    let (mut context, fixtures) = setup().await;
    let mut ix = round_trip_ix(&fixtures, fixtures.authority.pubkey(), 10);
    // The 19 fixed accounts are followed by [bitmap A, tick A, bitmap B, tick B].
    ix.accounts[22].pubkey = fixtures.pool_a.tick_array;
    let blockhash = context.banks_client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(
        &[ix],
        Some(&context.payer.pubkey()),
        &[&context.payer, &fixtures.authority],
        blockhash,
    );
    assert!(context.banks_client.process_transaction(tx).await.is_err());
    assert_eq!(token_amount(&mut context, fixtures.base_user).await, 1_000);
    assert_eq!(
        token_amount(&mut context, fixtures.intermediate_user).await,
        0
    );
}
