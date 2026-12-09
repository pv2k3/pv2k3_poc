import { db, registryWrite, change } from "../src/config/database.ts";

const axisNotice = "https://www.axismf.com/cms/sites/default/files/Statutory/84.%20Notice%20Cum%20Addendum%20-%20Change%20in%20name%20of%20Tax%20Saving%20Scheme%20and%20Cessation.pdf";
const amfiDetails = "https://www.amfiindia.com/otherdata/scheme-details";
const hsbcNotice = "https://www.assetmanagement.hsbc.co.in/api/v1/downloadfile/Notices%20and%20Addendum/2022/Addendum%20-%20Changes%20in%20Midcap%20Fund.pdf";
const entries = [
  { key: "axis", amc: "Axis Mutual Fund", schemes: [
    ["Axis ELSS Tax Saver Fund", "Axis Long Term Equity Fund", axisNotice],
    ["Axis Nifty 50 Index Fund"],
  ] },
  { key: "hdfc", amc: "HDFC Mutual Fund", schemes: [["HDFC Nifty 50 Index Fund"]] },
  { key: "icici prudential", amc: "ICICI Prudential Mutual Fund", schemes: [
    ["ICICI Prudential Large Cap Fund", "ICICI Prudential Bluechip Fund", amfiDetails],
  ] },
  { key: "hsbc", amc: "HSBC Mutual Fund", schemes: [["HSBC Midcap Fund", "L&T Midcap Fund", hsbcNotice]] },
  { key: "ppfas", amc: "PPFAS Mutual Fund", schemes: [
    ["Parag Parikh Flexi Cap Fund"], ["Parag Parikh Liquid Fund"], ["Parag Parikh ELSS Tax Saver Fund"],
    ["Parag Parikh Conservative Hybrid Fund"], ["Parag Parikh Arbitrage Fund"],
    ["Parag Parikh Dynamic Asset Allocation Fund"], ["Parag Parikh Large Cap Fund"],
  ] },
  { key: "360 one", amc: "360 ONE Mutual Fund", schemes: [] },
  ...[["bandhan", "Bandhan"], ["edelweiss", "Edelweiss"], ["kotak", "Kotak"],
    ["mahindra manulife", "Mahindra Manulife"], ["nippon india", "Nippon India"], ["tata", "Tata"],
    ["sbi", "SBI"], ["dsp", "DSP"], ["navi", "Navi"], ["groww", "Groww"]].map(([key, name]) => ({ key, amc: name + " Mutual Fund", schemes: [] })),
];

try {
  await registryWrite(async tx => {
    for (const entry of entries) {
      const fund = await tx.amc.upsert({ where: { sourceKey: entry.key }, update: {},
        create: { sourceKey: entry.key, name: entry.amc } });
      for (const [name, alias, evidence] of entry.schemes) {
        let scheme = await tx.scheme.findFirst({ where: { amcId: fund.id, OR: [
          { name }, { aliases: { some: { name } } }, ...(alias ? [{ name: alias }] : []),
        ] } });
        if (!scheme) {
          scheme = await tx.scheme.create({ data: { name, amcId: fund.id, status: "INACTIVE",
            statusHistory: { create: { current: "INACTIVE", evidenceUrl: evidence || amfiDetails, effectiveOn: new Date() } } } });
          await change(tx, "scheme", scheme.id, { baseline: true });
        }
        if (alias && alias !== scheme.name) await tx.schemeAlias.upsert({
          where: { schemeId_name: { schemeId: scheme.id, name: alias } }, update: {},
          create: { schemeId: scheme.id, name: alias, evidence },
        });
      }
    }
  });
} finally { await db.$disconnect(); }
