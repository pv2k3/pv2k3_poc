import { change } from "../../config/database.ts";

/**
 * Folds a duplicate AMC into the surviving one: schemes, documents and aliases move over, and the retired
 * name and key stay as aliases so later feeds and filings still resolve to the survivor.
 */
export async function mergeAmcs(tx, fromId: string, intoId: string) {
  const from = await tx.amc.findUnique({ where: { id: fromId }, include: { aliases: true } });
  if (!from) throw new Error("AMC not found");
  const schemes = await tx.scheme.updateMany({ where: { amcId: fromId }, data: { amcId: intoId } });
  const documents = await tx.document.updateMany({ where: { amcId: fromId }, data: { amcId: intoId } });
  for (const name of new Set([from.name, from.sourceKey, ...from.aliases.map(alias => alias.name)])) {
    await tx.amcAlias.upsert({ where: { amcId_name: { amcId: intoId, name } }, update: {}, create: { amcId: intoId, name } });
  }
  await tx.amcAlias.deleteMany({ where: { amcId: fromId } });
  await tx.amc.delete({ where: { id: fromId } });
  await change(tx, "amc", intoId, { merged: fromId });
  return { movedSchemes: schemes.count, movedDocuments: documents.count, amcId: intoId };
}

/**
 * Folds a duplicate scheme (typically a seed or draft placeholder) into the scheme AMFI identified: plans, document
 * links, history, aliases and succession links move over, and the duplicate's name stays as an alias.
 */
export async function mergeSchemes(tx, fromId: string, intoId: string) {
  const from = await tx.scheme.findUnique({ where: { id: fromId }, include: { aliases: true, documents: true } });
  if (!from) throw new Error("Scheme not found");
  await tx.plan.updateMany({ where: { schemeId: fromId }, data: { schemeId: intoId } });
  if (from.documents.length) {
    await tx.documentScheme.createMany({ data: from.documents.map(link => ({ documentId: link.documentId, schemeId: intoId, evidence: link.evidence })), skipDuplicates: true });
    await tx.documentScheme.deleteMany({ where: { schemeId: fromId } });
  }
  await tx.statusHistory.updateMany({ where: { schemeId: fromId }, data: { schemeId: intoId } });
  await tx.attributeHistory.updateMany({ where: { schemeId: fromId }, data: { schemeId: intoId } });
  await tx.scheme.updateMany({ where: { successorId: fromId }, data: { successorId: intoId } });
  await tx.scheme.updateMany({ where: { parentId: fromId }, data: { parentId: intoId } });
  const names = new Set([from.name, ...from.aliases.map(alias => alias.name)]);
  await tx.schemeAlias.createMany({ data: [...names].map(name => ({ schemeId: intoId, name, evidence: "merged duplicate scheme" })), skipDuplicates: true });
  await tx.schemeAlias.deleteMany({ where: { schemeId: fromId } });
  await tx.scheme.delete({ where: { id: fromId } });
  await change(tx, "scheme", intoId, { merged: fromId });
}
