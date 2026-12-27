/**
 * @fileoverview BOJ database directory from section II.3.(2) of the Time-Series Data Search API manual.
 * @module services/boj-databases
 */

/** Credit requested by the BOJ for services using its statistics API. */
export const BOJ_ATTRIBUTION =
  'This service uses the API provided by the "Bank of Japan Time-Series Data Search." The Bank of Japan does not guarantee the content of the service.';

/** Credit and source for the processed yield tables, also used on mixed canvases. */
export const MOF_ATTRIBUTION =
  'Processed from Ministry of Finance, Japan, Japanese Government Bond Interest Rate CSV files (https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/index.htm).';

const categories: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> = [
  [
    'Interest Rates on Deposits and Loans',
    {
      IR01: 'The Basic Discount Rates and Basic Loan Rates (Previously Indicated as “Official Discount Rates”)',
      IR02: 'Average Interest Rates Posted at Financial Institutions by Type of Deposit',
      IR03: 'Average Interest Rates on Time Deposits by Term',
      IR04: 'Average Contract Interest Rates on Loans and Discounts',
    },
  ],
  [
    'Financial Markets',
    {
      FM01: 'Uncollateralized Overnight Call Rate (average) (Updated every business day)',
      FM02: 'Short-term Money Market Rates',
      FM03: 'Amounts Outstanding in Short-term Money Market',
      FM04: 'Amounts Outstanding in the Call Money Market',
      FM05: 'Issuance, Redemption, and Outstanding of Public and Corporate Bonds',
      FM06: 'Trading of Interest-bearing Government Bonds by Purchaser (Interest-bearing Government Bonds)',
      FM07: '(Reference) Government Bonds Sales Over the Counter / Counter Sales Ratio (through January 2004)',
      FM08: 'Foreign Exchange Rates',
      FM09: 'Effective Exchange Rate',
    },
  ],
  [
    'Payment and Settlement',
    {
      PS01: 'Other Payment and Settlement Systems',
      PS02: 'Basic Figures on Fails',
    },
  ],
  [
    'Money, Deposits and Loans',
    {
      MD01: 'Monetary Base',
      MD02: 'Money Stock',
      MD03: 'Monetary Survey',
      MD04: '(Reference) Changes in Money Stock (M2+CDs) and Credit',
      MD05: 'Currency in Circulation',
      MD06: 'Sources of Changes in Current Account Balances at the Bank of Japan and Market Operations (Final Figures)',
      MD07: 'Reserves',
      MD08: 'BOJ Current Account Balances by Sector',
      MD09: "Monetary Base and the Bank of Japan's Transactions",
      MD10: 'Amounts Outstanding of Deposits by Depositor',
      MD11: 'Deposits, Vault Cash, and Loans and Bills Discounted',
      MD12: 'Deposits, Vault Cash, and Loans and Bills Discounted by Prefecture (Domestically Licensed Banks)',
      MD13: 'Principal Figures of Financial Institutions',
      MD14: 'Time Deposits: Amounts Outstanding and New Deposits by Maturity',
      LA01: 'Loans and Bills Discounted by Sector',
      LA02: 'Loans and Discounts by the Bank of Japan',
      LA03: 'Outstanding of Loans (Others)',
      LA04: 'Commitment Lines Extended by Japanese Banks',
      LA05: 'Senior Loan Officer Opinion Survey on Bank Lending Practices at Large Japanese Banks',
    },
  ],
  [
    'Balance Sheets of the Bank of Japan and Financial Institutions',
    {
      BS01: 'Bank of Japan Accounts',
      BS02: 'Financial Institutions Accounts',
    },
  ],
  [
    'Flow of Funds',
    {
      FF: 'Flow of Funds',
    },
  ],
  [
    'Other Bank of Japan Statistics',
    {
      OB01: "Bank of Japan's Transactions with the Government",
      OB02: 'Collateral Accepted by the Bank of Japan',
    },
  ],
  [
    'TANKAN',
    {
      CO: 'TANKAN',
    },
  ],
  [
    'Prices',
    {
      PR01: 'Corporate Goods Price Index (CGPI)',
      PR02: 'Services Producer Price Index (SPPI)',
      PR03: 'Input-Output Price Index of the Manufacturing Industry by Sector (IOPI)',
      PR04: '<Satellite series> Final Demand-Intermediate Demand price indexes (FD-ID price indexes)',
    },
  ],
  [
    'Public Finance',
    {
      PF01: 'Statement of Receipts and Payments of the Treasury Accounts',
      PF02: 'National Government Debt',
    },
  ],
  [
    'Balance of Payments and BIS-Related Statistics',
    {
      BP01: 'Balance of Payments',
      DER: 'Regular Derivatives Market Statistics in Japan',
      BIS: 'BIS International Locational Banking Statistics and BIS International Consolidated Banking Statistics in Japan',
    },
  ],
  [
    'Others',
    {
      OT: 'Others',
    },
  ],
];

/** Directory in publication order, independent of local catalog readiness. */
export const BOJ_DATABASES = categories.flatMap(([category, databases]) =>
  Object.entries(databases).map(([code, name]) => ({ code, name, category })),
);
