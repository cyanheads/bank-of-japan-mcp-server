/**
 * @fileoverview Bank of Japan Tankan codebook, including labels whose meaning depends on survey item.
 * @module services/boj-tankan-codebook
 */

const entries = {
  aggregation: [
    ['F', 'Simple aggregates'],
    ['G', 'Amount of "population estimates"'],
  ],
  industry: [
    ['0000', 'All industries'],
    ['1000', 'Manufacturing'],
    ['1020', 'Textiles'],
    ['1030', 'Lumber & Wood products'],
    ['1050', 'Pulp & Paper'],
    ['1060', 'Chemicals'],
    ['1070', 'Petroleum & Coal products'],
    ['1100', 'Ceramics, Stone & Clay'],
    ['1110', 'Iron & Steel'],
    ['1120', 'Nonferrous metals'],
    ['1010', 'Food & Beverages'],
    ['1130', 'Processed metals'],
    ['1149', 'General-purpose, Production & Business oriented machinery'],
    ['1141', 'General-purpose machinery'],
    ['1142', 'Production machinery'],
    ['1143', 'Business oriented machinery'],
    ['1150', 'Electrical machinery'],
    ['1160', 'Transportation machinery'],
    ['1185', 'Shipbuilding, Heavy machinery & Other transportation machinery'],
    ['1180', 'Motor vehicles'],
    ['1500', 'Other manufacturing'],
    ['3030', 'Basic materials'],
    ['3040', 'Processing'],
    ['2000', 'Nonmanufacturing'],
    ['2011', 'Construction'],
    ['2019', 'Real estate,Goods rental & Leasing'],
    ['2012', 'Real estate'],
    ['2090', 'Goods rental & Leasing'],
    ['2020', 'Wholesaling & Retailing'],
    ['2021', 'Wholesaling'],
    ['2024', 'Retailing'],
    ['2040', 'Transport & Postal activities'],
    ['2059', 'Information communication'],
    ['2050', 'Communications'],
    ['2051', 'Information services'],
    ['2052', 'Other information communication'],
    ['2060', 'Electric & Gas utilities'],
    ['2081', 'Services for businesses'],
    ['2082', 'Services for individuals'],
    ['2100', 'Accomodations, Eating & Drinking services'],
    ['2500', 'Mining & Quarrying of stone and gravel'],
    ['5000', 'Financial institutions'],
    ['5100', 'Banks'],
    ['5200', 'Financial institutions for cooperative organizations'],
    ['5400', 'Financial products transaction dealers'],
    ['5500', 'Insurance companies'],
    ['5600', 'Non-deposit money corporations'],
    ['6000', 'Financial institutions, Business consultants & pure holding companies'],
    ['6001', 'Business consultants & pure holding companies'],
    ['0001', 'All industries including Financial institutions'],
    ['0002', 'All industries including Business consultants & pure holding companies'],
    [
      '0003',
      'All industries including Financial institutions and Business consultants & pure holding companies',
    ],
    ['2001', 'Nonmanufacturing including Financial institutions'],
    ['2002', 'Nonmanufacturing including Business consultants & pure holding companies'],
    [
      '2003',
      'Nonmanufacturing including Financial institutions and Business consultants & pure holding companies',
    ],
    ['1140', '(discontinued)Industrial machinery'],
    ['1200', '(discontinued)Precision machinery'],
    ['2010', '(discontinued)Construction & Real estate'],
    ['2080', '(discontinued)Services'],
  ],
  item: [
    ['601', 'Business Conditions', 'Judgement Survey'],
    ['602', 'Domestic Supply & Demand Conditions for Products and Services', 'Judgement Survey'],
    ['603', 'Overseas Supply & Demand Conditions for Products', 'Judgement Survey'],
    ['604', 'Inventory Level of Finished Goods & Merchandise', 'Judgement Survey'],
    ['605', "Wholesalers' Inventory Level", 'Judgement Survey'],
    ['607', 'Production Capacity', 'Judgement Survey'],
    ['608', 'Employment Conditions', 'Judgement Survey'],
    ['609', 'Financial Position', 'Judgement Survey'],
    ['612', 'Lending Attitude of Financial institutions', 'Judgement Survey'],
    ['613', 'Change in Interest Rate on Loans', 'Judgement Survey'],
    ['614', 'Change in Output Prices', 'Judgement Survey'],
    ['615', 'Change in Input Prices', 'Judgement Survey'],
    ['619', 'Conditions for CP Issuance (Based on CP-Issuing Enterprises)', 'Judgement Survey'],
    [
      '679',
      '(discontinued)Conditions for CP Issuance(Based on All Enterprises)',
      'Judgement Survey',
    ],
    ['102', 'Sales', 'Annual Projections'],
    ['151', 'Domestic Sales', 'Annual Projections'],
    ['104', 'Exports', 'Annual Projections'],
    ['308', 'Current Profits', 'Annual Projections'],
    ['309', 'Net Income', 'Annual Projections'],
    ['109', 'Fixed Investment(including Land Purchasing Expenses) *', 'Annual Projections'],
    ['108', 'Land Purchasing Expenses *', 'Annual Projections'],
    ['112', 'Software Investment *', 'Annual Projections'],
    ['117', 'R&D Investment *', 'Annual Projections'],
    [
      '162',
      'Software and Fixed Investment excluding Land Purchasing Expenses *',
      'Annual Projections',
    ],
    [
      '164',
      'Software, R&D, and Fixed Investment excluding Land Purchasing Expenses *',
      'Annual Projections',
    ],
    ['118', 'Predicted Exchange Rates (U.S. dollar-yen)', 'Annual Projections'],
    ['119', 'Predicted Exchange Rates (Euro-yen)', 'Annual Projections'],
    [
      '153',
      'Predicted Exchange Rates of Exporting Enterprises (U.S. dollar-yen)',
      'Annual Projections',
    ],
    ['154', 'Predicted Exchange Rates of Exporting Enterprises (Euro-yen)', 'Annual Projections'],
    ['871', 'Ratio of Current Profit to Sales', 'Annual Projections'],
    [
      '355',
      'Number of Enterprises Reporting Increase or Decrease in Profits',
      'Annual Projections',
    ],
    ['354', 'Number of Enterprises Reporting Deficits', 'Annual Projections'],
    ['305', '(discontinued)Operating Profits', 'Annual Projections'],
    ['150', '(discontinued)Predicted Exchange Rates', 'Annual Projections'],
    ['302', '(discontinued)Material Costs', 'Annual Projections'],
    ['303', '(discontinued)Personnel Expenses', 'Annual Projections'],
    ['304', '(discontinued)Depreciation', 'Annual Projections'],
    ['306', '(discontinued)Financial Income', 'Annual Projections'],
    ['307', '(discontinued)Financial Expenses', 'Annual Projections'],
    ['110', '(discontinued)Lease Assets (in Fixed Investment)', 'Annual Projections'],
    ['111', '(discontinued)Purchasing Expenses of Equipments for Lease', 'Annual Projections'],
    ['113', '(discontinued)Lease Assets (in Software Investment)', 'Annual Projections'],
    ['114', '(discontinued)Purchasing Expenses of Software for Lease', 'Annual Projections'],
    ['201', 'Outlook for Output Prices (1 year ahead)', 'Inflation Outlook of Enterprises'],
    ['202', 'Outlook for Output Prices (3 years ahead)', 'Inflation Outlook of Enterprises'],
    ['203', 'Outlook for Output Prices (5 years ahead)', 'Inflation Outlook of Enterprises'],
    ['204', 'Outlook for General Prices (1 year ahead)', 'Inflation Outlook of Enterprises'],
    ['205', 'Outlook for General Prices (3 years ahead)', 'Inflation Outlook of Enterprises'],
    ['206', 'Outlook for General Prices (5 years ahead)', 'Inflation Outlook of Enterprises'],
    ['401', 'Number of New Graduates Hired', 'Number of New Graduates Hired'],
    ['511', 'Total Sales (Consolidated basis)', 'Overseas Business Activities'],
    ['512', 'Overseas Sales (Consolidated basis)', 'Overseas Business Activities'],
    ['513', 'Current Profits (Consolidated basis)', 'Overseas Business Activities'],
    ['514', 'Total Fixed Investment (Consolidated basis)', 'Overseas Business Activities'],
    ['515', 'Overseas Fixed Investment (Consolidated basis)', 'Overseas Business Activities'],
    ['851', 'Domestic Sales (Consolidated basis)', 'Overseas Business Activities'],
    ['852', 'Domestic Fixed Investment (Consolidated basis)', 'Overseas Business Activities'],
    ['853', 'Share of Overseas Sales in Total Sales', 'Overseas Business Activities'],
    [
      '854',
      'Share of Overseas Fixed Investment in Total Fixed Investment',
      'Overseas Business Activities',
    ],
    [
      '157',
      'Predicted Exchange Rates (U.S. dollar-yen) (Consolidated basis)',
      'Overseas Business Activities',
    ],
    [
      '158',
      'Predicted Exchange Rates (Euro-yen) (Consolidated basis)',
      'Overseas Business Activities',
    ],
    ['011', '(discontinued)Loans from Financial institutions', 'Quarterly Data'],
    ['012', '(discontinued)Commercial Paper', 'Quarterly Data'],
    ['014', '(discontinued)Corporate Bonds', 'Quarterly Data'],
    ['054', '(discontinued)Liquidity', 'Quarterly Data'],
    ['016', '(discontinued)Cash & Deposits', 'Quarterly Data'],
    ['017', '(discontinued)Securities Listed as Liquid Assets', 'Quarterly Data'],
    ['018', '(discontinued)Securities Listed as Fixed Assets', 'Quarterly Data'],
    ['019', '(discontinued)Number of Employees', 'Quarterly Data'],
    ['020', '(discontinued)Part-time Workers', 'Quarterly Data'],
    ['021', '(discontinued)Total Liabilities', 'Quarterly Data'],
    ['022', '(discontinued)Total Assets', 'Quarterly Data'],
    ['811', '(discontinued)Ratio of Liquidity', 'Quarterly Data'],
    ['616', '(discontinued)Interest-bearing Debt Outstanding', 'Forecast Judgements'],
    ['617', '(discontinued)Level of Liquidity', 'Forecast Judgements'],
    ['618', '(discontinued)Number of Employees', 'Forecast Judgements'],
  ],
  series_type: [
    ['A', 'Nominal Yen-denominated Figures, Ratio etc.'],
    ['B', 'Number of Reporting Companies'],
    ['C', 'Year-to-year Percent Change'],
    ['F', 'Percentage Share of the Number of Respondents Choosing Each Alternative'],
    ['G', 'Diffusion Index'],
    ['2', 'Revision Rate'],
    ['H', "The Average of Enterprises' Inflation Outlook"],
    ['D', 'Average'],
  ],
  frequency: [
    ['CQ', 'Quarterly'],
    ['FH', 'Half Year (Fiscal Year)'],
    ['FY', 'Fiscal Year'],
  ],
  horizon: [
    ['0', 'Actual result', 'Judgement Survey'],
    ['1', 'Forecast', 'Judgement Survey'],
    ['0', 'Actual result', 'Annual Projections'],
    ['1', 'Forecast', 'Annual Projections'],
    ['2', 'Forecast in December', 'Annual Projections'],
    ['3', 'Forecast in September', 'Annual Projections'],
    ['4', 'Forecast in June', 'Annual Projections'],
    ['5', 'Forecast in March', 'Annual Projections'],
    ['0', 'Actual result', 'Inflation Outlook of Enterprises, Quarterly data'],
    ['0', 'Actual result', 'Number of graduates hired'],
    ['1', 'Forecast', 'Number of graduates hired'],
    ['2', 'Forecast 3', 'Number of graduates hired'],
    ['3', 'Forecast 2', 'Number of graduates hired'],
    ['4', 'Forecast 1', 'Number of graduates hired'],
    ['0', 'Actual result (Latest, final in June)', 'Overseas Business Activities'],
    ['1', 'Forecast', 'Overseas Business Activities'],
    ['2', 'Forecast in December', 'Overseas Business Activities'],
    ['3', 'Forecast in September', 'Overseas Business Activities'],
    ['4', 'Forecast in June', 'Overseas Business Activities'],
    ['5', 'Forecast in March', 'Overseas Business Activities'],
    ['6', 'Actual result 4 (March)', 'Overseas Business Activities'],
    ['7', 'Actual result 3 (December)', 'Overseas Business Activities'],
    ['8', 'Actual result 2 (September)', 'Overseas Business Activities'],
    ['9', 'Actual result 1 (June)', 'Overseas Business Activities'],
  ],
  size: [
    ['0', 'All Enterprises'],
    ['1', 'Large Enterprises'],
    ['2', 'Medium-sized Enterprises'],
    ['3', 'Small Enterprises'],
  ],
  detail_item: [
    [
      '010',
      'Answer 1',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Judgement Survey)',
    ],
    [
      '020',
      'Answer 2',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Judgement Survey)',
    ],
    [
      '030',
      'Answer 3',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Judgement Survey)',
    ],
    [
      '010',
      'Increase in profits',
      'Number of Enterprises Reporting Increase or Decrease in Current Profits',
    ],
    [
      '020',
      'Upturn in profits',
      'Number of Enterprises Reporting Increase or Decrease in Current Profits',
    ],
    [
      '030',
      'Decrease in deficits',
      'Number of Enterprises Reporting Increase or Decrease in Current Profits',
    ],
    [
      '040',
      'Subtotal for increase',
      'Number of Enterprises Reporting Increase or Decrease in Current Profits',
    ],
    [
      '050',
      'Decrease in profits',
      'Number of Enterprises Reporting Increase or Decrease in Current Profits',
    ],
    [
      '060',
      'Change from profits to deficits',
      'Number of Enterprises Reporting Increase or Decrease in Current Profits',
    ],
    [
      '070',
      'Increase in deficits',
      'Number of Enterprises Reporting Increase or Decrease in Current Profits',
    ],
    [
      '080',
      'Subtotal for decrease',
      'Number of Enterprises Reporting Increase or Decrease in Current Profits',
    ],
    ['090', 'Unchanged', 'Number of Enterprises Reporting Increase or Decrease in Current Profits'],
    [
      '010',
      'Option 1 (Rate of changes relative to the current level, around +20%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)',
    ],
    [
      '020',
      'Option 2 (Rate of changes relative to the current level, around +15%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)',
    ],
    [
      '030',
      'Option 3 (Rate of changes relative to the current level, around +10%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)',
    ],
    [
      '040',
      'Option 4 (Rate of changes relative to the current level, around +5%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)',
    ],
    [
      '050',
      'Option 5 (Rate of changes relative to the current level, around 0%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)',
    ],
    [
      '060',
      'Option 6 (Rate of changes relative to the current level, around -5%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)',
    ],
    [
      '070',
      'Option 7 (Rate of changes relative to the current level, around -10%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)',
    ],
    [
      '080',
      'Option 8 (Rate of changes relative to the current level, around -15%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)',
    ],
    [
      '090',
      'Option 9 (Rate of changes relative to the current level, around -20%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)',
    ],
    [
      '100',
      "Don't know",
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)',
    ],
    [
      '110',
      'Option 11 (In annual percent rate change, around +6%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '120',
      'Option 12 (In annual percent rate change, around +5%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '130',
      'Option 13 (In annual percent rate change, around +4%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '140',
      'Option 14 (In annual percent rate change, around +3%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '150',
      'Option 15 (In annual percent rate change, around +2%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '160',
      'Option 16 (In annual percent rate change, around +1%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '170',
      'Option 17 (In annual percent rate change, around 0%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '180',
      'Option 18 (In annual percent rate change, around -1%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '190',
      'Option 19 (In annual percent rate change, around -2%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '200',
      'Option 20 (In annual percent rate change, around -3%)',
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '900',
      "Don't have clear views on General Prices(Sum of Option 21-23)",
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '210',
      "Option 21 (Don't have clear views on General Prices：Uncertainty over the future outlook is high)",
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '220',
      "Option 22 (Don't have clear views on General Prices：Not really conscious of inflation fluctuations because they should not influence the strategy of the institution)",
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    [
      '230',
      "Option 23 (Don't have clear views on General Prices：Other )",
      'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)',
    ],
    ['000', 'Ordinary figures', 'Other'],
  ],
} satisfies Record<string, [code: string, label: string, group?: string][]>;

export type TankanDimension = keyof typeof entries;
export interface TankanReference {
  code: string;
  dimension: TankanDimension;
  group?: string;
  label: string;
}

/** Labels follow the BOJ's published codebook order and retain group-dependent meanings. */
export const TANKAN_REFERENCE = (Object.keys(entries) as TankanDimension[]).flatMap((dimension) =>
  entries[dimension].map(
    ([code, label, group]): TankanReference => ({
      dimension,
      code,
      label,
      ...(group ? { group } : {}),
    }),
  ),
);
const byDimension = new Map<TankanDimension, Map<string, TankanReference[]>>();
for (const entry of TANKAN_REFERENCE) {
  const byCode = byDimension.get(entry.dimension) ?? new Map<string, TankanReference[]>();
  const meanings = byCode.get(entry.code) ?? [];
  meanings.push(entry);
  byCode.set(entry.code, meanings);
  byDimension.set(entry.dimension, byCode);
}

/** Decode source positions, retaining a code without a label when the BOJ codebook has no matching meaning. */
export function decodeTankan(code: string) {
  const component = (dimension: TankanDimension, value: string, group?: string) => {
    const meanings = byDimension.get(dimension)?.get(value) ?? [];
    const meaning = group
      ? meanings.find((entry) => entry.group === group)
      : meanings.length === 1
        ? meanings[0]
        : undefined;
    return { code: value, ...(meaning ? { label: meaning.label } : {}) };
  };
  const item = code.slice(9, 12);
  const itemGroup = byDimension.get('item')?.get(item)?.[0]?.group;
  const horizonGroup =
    itemGroup === 'Quarterly Data' || itemGroup === 'Inflation Outlook of Enterprises'
      ? 'Inflation Outlook of Enterprises, Quarterly data'
      : itemGroup === 'Number of New Graduates Hired'
        ? 'Number of graduates hired'
        : itemGroup;
  const detail = code.slice(17);
  const detailGroup =
    detail === '000'
      ? 'Other'
      : item === '355'
        ? 'Number of Enterprises Reporting Increase or Decrease in Current Profits'
        : itemGroup === 'Judgement Survey'
          ? 'Percentage Share of the Number of Respondents Choosing Each Alternative(Judgement Survey)'
          : ['201', '202', '203'].includes(item)
            ? 'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for Output Prices)'
            : ['204', '205', '206'].includes(item)
              ? 'Percentage Share of the Number of Respondents Choosing Each Alternative(Outlook for General Prices)'
              : undefined;
  return {
    aggregation: component('aggregation', code.slice(4, 5)),
    industry: component('industry', code.slice(5, 9)),
    item: component('item', item),
    series_type: component('series_type', code.slice(12, 13)),
    frequency: component('frequency', code.slice(13, 15)),
    horizon: component('horizon', code.slice(15, 16), horizonGroup),
    size: component('size', code.slice(16, 17)),
    detail_item: component('detail_item', detail, detailGroup),
  };
}
