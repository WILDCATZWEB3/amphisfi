-- Forward migration: switch Amphis defaults and verified protocol registry to Solana Mainnet (chain='solana', chain_id=101).
-- Additive and backward-compatible with existing archived rows.

ALTER TABLE public.wallets
  ALTER COLUMN chain SET DEFAULT 'solana';

ALTER TABLE public.protocols
  ALTER COLUMN chain_id SET DEFAULT 101;

ALTER TABLE public.protocol_contracts
  ALTER COLUMN chain_id SET DEFAULT 101;

-- Relax the EVM-only CHECK constraint on protocol_contracts.address so Solana Base58 program IDs are accepted
-- while keeping any historical 0x rows valid.
DO $$
DECLARE
  con record;
BEGIN
  FOR con IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.protocol_contracts'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%0x%'
  LOOP
    EXECUTE format('ALTER TABLE public.protocol_contracts DROP CONSTRAINT IF EXISTS %I', con.conname);
  END LOOP;
END $$;

ALTER TABLE public.protocol_contracts
  ADD CONSTRAINT protocol_contracts_address_format_check
  CHECK (
    address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'
    OR address ~* '^0x[0-9a-fA-F]{40}$'
  );

-- Seed verified Solana Mainnet DEX protocols (chain_id = 101).
INSERT INTO public.protocols (
  slug, name, category, website_url, docs_url, source, source_url, verification_status, chain_id, notes
)
VALUES
  (
    'jupiter',
    'Jupiter',
    'dex',
    'https://jup.ag/',
    'https://station.jup.ag/docs',
    'jupiter-docs',
    'https://station.jup.ag/docs/apis/swap-api',
    'verified',
    101,
    'Solana Mainnet swap aggregator (Jupiter v6).'
  ),
  (
    'raydium',
    'Raydium',
    'dex',
    'https://raydium.io/',
    'https://docs.raydium.io/',
    'raydium-docs',
    'https://docs.raydium.io/raydium/protocol/developers/addresses',
    'verified',
    101,
    'Solana Mainnet AMM v4, CPMM, and CLMM liquidity programs.'
  ),
  (
    'pumpfun',
    'Pump.fun',
    'dex',
    'https://pump.fun/',
    'https://pump.fun/',
    'solana-mainnet-registry',
    'https://solscan.io/account/6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
    'verified',
    101,
    'Solana Mainnet bonding curve and PumpSwap AMM programs.'
  ),
  (
    'meteora',
    'Meteora',
    'dex',
    'https://www.meteora.ag/',
    'https://docs.meteora.ag/',
    'meteora-docs',
    'https://docs.meteora.ag/developer-guide/home',
    'verified',
    101,
    'Solana Mainnet DLMM, Dynamic AMM, and DAMM v2 programs.'
  ),
  (
    'orca',
    'Orca Whirlpool',
    'dex',
    'https://www.orca.so/',
    'https://dev.orca.so/',
    'orca-docs',
    'https://dev.orca.so/',
    'verified',
    101,
    'Solana Mainnet concentrated liquidity Whirlpool program.'
  )
ON CONFLICT (slug) DO UPDATE SET
  chain_id = EXCLUDED.chain_id,
  verification_status = EXCLUDED.verification_status,
  website_url = EXCLUDED.website_url,
  docs_url = EXCLUDED.docs_url,
  source = EXCLUDED.source,
  source_url = EXCLUDED.source_url,
  notes = EXCLUDED.notes,
  updated_at = now();

-- Seed verified Solana Mainnet program IDs (preserving exact Base58 case in address and address_normalized).
INSERT INTO public.protocol_contracts (
  protocol_id, chain_id, role, address, address_normalized, source, source_url
)
SELECT
  p.id,
  101,
  c.role,
  c.address,
  c.address,
  c.source,
  c.source_url
FROM (VALUES
  ('jupiter', 'aggregator_v6', 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', 'jupiter-docs', 'https://station.jup.ag/docs/apis/swap-api'),
  ('raydium', 'amm_v4', '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', 'raydium-docs', 'https://docs.raydium.io/raydium/protocol/developers/addresses'),
  ('raydium', 'cpmm', 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', 'raydium-docs', 'https://docs.raydium.io/raydium/protocol/developers/addresses'),
  ('raydium', 'clmm', 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', 'raydium-docs', 'https://docs.raydium.io/raydium/protocol/developers/addresses'),
  ('pumpfun', 'bonding_curve', '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', 'solana-mainnet-registry', 'https://solscan.io/account/6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'),
  ('pumpfun', 'pumpswap_amm', 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', 'solana-mainnet-registry', 'https://solscan.io/account/pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'),
  ('meteora', 'dlmm', 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', 'meteora-docs', 'https://docs.meteora.ag/developer-guide/home'),
  ('meteora', 'dynamic_amm', 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB', 'meteora-docs', 'https://docs.meteora.ag/developer-guide/home'),
  ('meteora', 'damm_v2', 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG', 'meteora-docs', 'https://docs.meteora.ag/developer-guide/home'),
  ('orca', 'whirlpool', 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', 'orca-docs', 'https://dev.orca.so/')
) AS c(slug, role, address, source, source_url)
JOIN public.protocols p ON p.slug = c.slug
ON CONFLICT (chain_id, address_normalized) DO NOTHING;
