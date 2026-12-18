// Handlers for deposit tools (create, get, edit)

import QuickBooks from "node-quickbooks";
import {
  promisify,
  promisifyWrite,
  getAccountCache,
  getDepartmentCache,
  resolveAccountRef,
  resolveEntityInput,
  toDepositEntity,
  toQboRef,
} from "../../client/index.js";
import type { ResolvedEntityRef } from "../../client/index.js";
import { buildQboUrl, validateAmount, toDollars, formatDollars, toCents, sumCents, outputReport, formatUpdateResult } from "../../utils/index.js";
import type { AccountCache, DepartmentCache } from "../../types/index.js";

// --- Interfaces ---

// A reference to an existing transaction that a deposit line draws from.
// The canonical use is clearing a Payment out of Undeposited Funds.
interface LinkedTxnInput {
  txn_id: string;
  txn_type: string;  // e.g. "Payment", "SalesReceipt", "JournalEntry"
}

interface LinkedTxn {
  TxnId: string;
  TxnType: string;
  TxnLineId?: string;
}

// For create_deposit lines
interface CreateDepositLineInput {
  amount: number;
  account_name?: string;
  account_id?: string;
  description?: string;
  entity_name?: string;
  entity_id?: string;
  entity_type?: string;
  linked_txn?: LinkedTxnInput[];
}

// For edit_deposit lines. A line_id preserves whatever Entity the line already
// carries; entity_name/entity_id set or replace it, and an empty entity_name
// clears it.
interface DepositLineInput {
  line_id?: string;  // Include to update existing line (preserves Entity ref)
  amount: number;
  account_name?: string;  // Required unless the line is linked to a Payment
  description?: string;
  entity_name?: string;
  entity_id?: string;
  entity_type?: string;
  linked_txn?: LinkedTxnInput[];
}

interface DepositLine {
  Id?: string;
  Amount: number;
  Description?: string;
  DetailType?: string;
  LinkedTxn?: LinkedTxn[];
  DepositLineDetail?: {
    AccountRef?: { value: string; name?: string };
    Entity?: {
      value: string;
      name?: string;
      type?: string;
    };
    ClassRef?: { value: string; name?: string };
  };
}

interface Deposit {
  Id: string;
  SyncToken: string;
  TxnDate: string;
  PrivateNote?: string;
  TotalAmt?: number;
  DepositToAccountRef?: { value: string; name?: string };
  DepartmentRef?: { value: string; name?: string };
  Line?: DepositLine[];
}

// --- Shared resolution helpers ---

// Deposit lines carry the ref straight into the payload, so narrow away the
// resolver's acctNum.
function accountRefFor(acctCache: AccountCache, name: string): { value: string; name: string } {
  return toQboRef(resolveAccountRef(acctCache, name));
}

function resolveDepartmentRef(
  deptCache: DepartmentCache,
  nameOrId: string
): { value: string; name: string } {
  const byId = deptCache.byId.get(nameOrId);
  if (byId) return { value: byId.Id, name: byId.FullyQualifiedName || byId.Name };

  let match = deptCache.byName.get(nameOrId.toLowerCase());
  if (!match) match = deptCache.items.find(d =>
    d.FullyQualifiedName?.toLowerCase().includes(nameOrId.toLowerCase())
  );
  if (!match) throw new Error(`Department not found: "${nameOrId}"`);
  return { value: match.Id, name: match.FullyQualifiedName || match.Name };
}


// --- Linked transactions ---

// Validate and convert linked_txn input to QBO's LinkedTxn shape. Returns
// undefined when the caller gave none.
function toLinkedTxn(input: LinkedTxnInput[] | undefined, label: string): LinkedTxn[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error(`${label}: linked_txn must be a non-empty array of {txn_id, txn_type}`);
  }
  return input.map((link, j) => {
    if (!link || !link.txn_id || !link.txn_type) {
      throw new Error(`${label}: linked_txn[${j}] needs both txn_id and txn_type`);
    }
    return { TxnId: String(link.txn_id), TxnType: String(link.txn_type) };
  });
}

// QBO quirk: a deposit line linked to a Payment must carry no DetailType and no
// DepositLineDetail. QBO derives the account (Undeposited Funds) and the
// customer from the Payment itself. Sending DetailType forces an AccountRef,
// and with one present QBO either rejects the line ("Select a bank account") or
// accepts it while silently dropping the LinkedTxn, which strands the Payment
// in Undeposited Funds.
function linksPayment(links: LinkedTxn[] | undefined): boolean {
  return links?.some(l => l.TxnType.toLowerCase() === "payment") ?? false;
}

function paymentLinkedLine(
  amount: number,
  links: LinkedTxn[],
  description?: string,
  id?: string
): DepositLine {
  return {
    ...(id && { Id: id }),
    Amount: amount,
    ...(description && { Description: description }),
    LinkedTxn: links,
  };
}

function rejectAccountOrEntityOnPaymentLink(
  line: { account_name?: string; account_id?: string; entity_name?: string; entity_id?: string },
  label: string
): void {
  if (line.account_name || line.account_id || line.entity_name || line.entity_id) {
    throw new Error(
      `${label}: a line linked to a Payment takes its account and customer from the Payment. ` +
      `Omit account_name/account_id/entity_name/entity_id on this line.`
    );
  }
}

function linkSummary(links: LinkedTxn[] | undefined): string {
  return links && links.length > 0
    ? ` (linked: ${links.map(l => `${l.TxnType} #${l.TxnId}`).join(", ")})`
    : "";
}

// --- Handlers ---

export async function handleCreateDeposit(
  client: QuickBooks,
  args: {
    deposit_to_account: string;
    txn_date: string;
    lines: CreateDepositLineInput[];
    department_name?: string;
    department_id?: string;
    memo?: string;
    draft?: boolean;
  }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const {
    deposit_to_account, txn_date, lines,
    department_name, department_id, memo, draft = true,
  } = args;

  if (!lines || lines.length === 0) {
    throw new Error("At least one line is required");
  }

  // Parallel cache fetch
  const [acctCache, deptCache] = await Promise.all([
    getAccountCache(client),
    getDepartmentCache(client),
  ]);

  // Resolve deposit_to_account
  const depositToRef = accountRefFor(acctCache, deposit_to_account);

  // Resolve header-level department
  let departmentRef: { value: string; name: string } | undefined;
  const deptInput = department_id || department_name;
  if (deptInput) {
    departmentRef = resolveDepartmentRef(deptCache, deptInput);
  }

  // Resolve lines. Entity resolution is async (customers are looked up on
  // demand rather than bulk-cached), so this is a loop rather than a map.
  const resolvedLines: Array<{
    accountRef?: { value: string; name: string };
    amountCents: number;
    amount: number;
    description?: string;
    entityRef?: ResolvedEntityRef;
    linkedTxn?: LinkedTxn[];
  }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const label = `Line ${i + 1}`;

    const linkedTxn = toLinkedTxn(line.linked_txn, label);
    if (linksPayment(linkedTxn)) {
      rejectAccountOrEntityOnPaymentLink(line, label);
      const amountCents = validateAmount(line.amount, label);
      resolvedLines.push({
        amountCents,
        amount: toDollars(amountCents),
        description: line.description,
        linkedTxn,
      });
      continue;
    }

    // Resolve account
    let accountRef: { value: string; name: string };
    if (line.account_id) {
      const byId = acctCache.byId.get(line.account_id);
      if (byId) {
        accountRef = { value: byId.Id, name: byId.FullyQualifiedName || byId.Name };
      } else {
        throw new Error(`${label}: Account ID not found: "${line.account_id}"`);
      }
    } else if (line.account_name) {
      accountRef = accountRefFor(acctCache, line.account_name);
    } else {
      throw new Error(`${label}: Either account_name or account_id is required`);
    }

    // Validate amount
    const amountCents = validateAmount(line.amount, label);

    // Resolve entity if provided. Nothing exists to preserve on create, so a
    // cleared entity and an absent one amount to the same thing.
    const entityRef = await resolveEntityInput(client, line, label);

    resolvedLines.push({
      accountRef,
      amountCents,
      amount: toDollars(amountCents),
      description: line.description,
      entityRef: entityRef ?? undefined,
      linkedTxn,
    });
  }

  // Calculate total for display
  const totalCents = sumCents(resolvedLines.map(l => l.amountCents));

  // Build QB deposit object
  const depositObject: Record<string, unknown> = {
    DepositToAccountRef: depositToRef,
    TxnDate: txn_date,
    ...(departmentRef && { DepartmentRef: departmentRef }),
    ...(memo && { PrivateNote: memo }),
    Line: resolvedLines.map(line => {
      if (!line.accountRef) {
        return paymentLinkedLine(line.amount, line.linkedTxn!, line.description);
      }
      const depositLineDetail: Record<string, unknown> = {
        AccountRef: line.accountRef,
      };
      if (line.entityRef) {
        depositLineDetail.Entity = toDepositEntity(line.entityRef);
      }
      return {
        Amount: line.amount,
        DetailType: "DepositLineDetail",
        ...(line.description && { Description: line.description }),
        DepositLineDetail: depositLineDetail,
        ...(line.linkedTxn && { LinkedTxn: line.linkedTxn }),
      };
    }),
  };

  if (draft) {
    const preview = [
      "DRAFT - Deposit Preview",
      "",
      `Date: ${txn_date}`,
      `Deposit To: ${depositToRef.name}`,
      `Department: ${departmentRef?.name || "(none)"}`,
      `Memo: ${memo || "(none)"}`,
      "",
      "Lines:",
      ...resolvedLines.map(l => {
        const entityStr = l.entityRef ? ` [${l.entityRef.type}: ${l.entityRef.name}]` : "";
        const descStr = l.description ? ` "${l.description}"` : "";
        const acctStr = l.accountRef ? l.accountRef.name : "(from linked Payment)";
        return `  ${acctStr}: $${l.amount.toFixed(2)}${entityStr}${descStr}${linkSummary(l.linkedTxn)}`;
      }),
      "  \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500",
      `  Total: $${formatDollars(totalCents)}`,
      "",
      "Set draft=false to create this deposit.",
    ].join("\n");

    return {
      content: [{ type: "text", text: preview }],
    };
  }

  // Create the deposit
  const result = await promisifyWrite<unknown>((cb) =>
    client.createDeposit(depositObject, cb)
  ) as { Id: string };

  const qboUrl = buildQboUrl("deposit", "txnId", result.Id);

  const response = [
    "Deposit Created!",
    "",
    `ID: ${result.Id}`,
    `Date: ${txn_date}`,
    `Deposit To: ${depositToRef.name}`,
    `Department: ${departmentRef?.name || "(none)"}`,
    `Total: $${formatDollars(totalCents)}`,
    "",
    `View in QuickBooks: ${qboUrl}`,
  ].join("\n");

  return {
    content: [{ type: "text", text: response }],
  };
}

export async function handleGetDeposit(
  client: QuickBooks,
  args: { id: string }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { id } = args;

  const deposit = await promisify<unknown>((cb) =>
    client.getDeposit(id, cb)
  ) as Deposit;
  const qboUrl = buildQboUrl("deposit", "txnId", deposit.Id);

  // Format summary
  const lines: string[] = [
    'Deposit',
    '=======',
    `ID: ${deposit.Id}`,
    `SyncToken: ${deposit.SyncToken}`,
    `Date: ${deposit.TxnDate}`,
    `Deposit To: ${deposit.DepositToAccountRef?.name || deposit.DepositToAccountRef?.value || '(default)'}`,
    `Department: ${deposit.DepartmentRef?.name || deposit.DepartmentRef?.value || '(none)'}`,
    `Memo: ${deposit.PrivateNote || '(none)'}`,
    `Total: $${(deposit.TotalAmt || 0).toFixed(2)}`,
    '',
    'Lines:',
  ];

  for (const line of deposit.Line || []) {
    if (line.DepositLineDetail) {
      const detail = line.DepositLineDetail;
      const acctName = detail.AccountRef?.name || detail.AccountRef?.value || '(no account)';
      const entityStr = detail.Entity?.name
        ? ` from ${detail.Entity.type || 'Entity'}: ${detail.Entity.name}`
        : '';
      const deptStr = detail.ClassRef?.name ? ` [${detail.ClassRef.name}]` : '';
      const descStr = line.Description ? ` "${line.Description}"` : '';
      lines.push(`  Line ${line.Id}: ${acctName} $${line.Amount.toFixed(2)}${entityStr}${deptStr}${descStr}${linkSummary(line.LinkedTxn)}`);
    } else if (line.LinkedTxn && line.LinkedTxn.length > 0) {
      const descStr = line.Description ? ` "${line.Description}"` : '';
      lines.push(`  Line ${line.Id}: $${line.Amount.toFixed(2)}${descStr}${linkSummary(line.LinkedTxn)}`);
    }
  }

  lines.push('');
  lines.push(`View in QuickBooks: ${qboUrl}`);

  return outputReport(`deposit-${deposit.Id}`, deposit, lines.join('\n'));
}

export async function handleEditDeposit(
  client: QuickBooks,
  args: {
    id: string;
    txn_date?: string;
    memo?: string;
    deposit_to_account?: string;
    department_name?: string;
    lines?: DepositLineInput[];
    draft?: boolean;
    expected_total?: number;  // For fixing corrupted deposits - bypasses validation
  }
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const { id, txn_date, memo, deposit_to_account, department_name, lines: newLines, draft = true, expected_total } = args;

  // Fetch current Deposit
  const current = await promisify<unknown>((cb) =>
    client.getDeposit(id, cb)
  ) as Deposit;

  // Always sparse. A full update nulls every writable field absent from the
  // payload. Sparse also handles line changes, including deletion, provided the
  // complete Line array is sent. See docs/quickbooks-api-limitations.md.
  const updated: Record<string, unknown> = {
    Id: current.Id,
    SyncToken: current.SyncToken,
    sparse: true,
  };
  // DepositToAccountRef is required for sparse updates
  if (current.DepositToAccountRef) {
    updated.DepositToAccountRef = current.DepositToAccountRef;
  }

  if (newLines && newLines.length > 0) {
    // Seed with the existing lines, stripping read-only fields
    updated.Line = (current.Line || []).map(line => {
      const { LineNum, CustomExtensions, ...rest } = line as unknown as Record<string, unknown>;
      return rest;
    });
  }

  if (txn_date !== undefined) updated.TxnDate = txn_date;
  if (memo !== undefined) updated.PrivateNote = memo;

  // Fetch caches when needed for header-level resolution or line processing
  const needsAcctCache = deposit_to_account !== undefined || (newLines && newLines.length > 0);
  const needsDeptCache = department_name !== undefined;

  const [acctCache, deptCache] = await Promise.all([
    needsAcctCache ? getAccountCache(client) : Promise.resolve(null),
    needsDeptCache ? getDepartmentCache(client) : Promise.resolve(null),
  ]);

  // Resolve deposit_to_account if provided
  if (deposit_to_account !== undefined) {
    const ref = accountRefFor(acctCache!, deposit_to_account);
    updated.DepositToAccountRef = ref;
  }

  // Resolve header-level department if provided
  if (department_name !== undefined) {
    const ref = resolveDepartmentRef(deptCache!, department_name);
    updated.DepartmentRef = ref;
  }

  // Process full line replacement if provided
  // QB API does not support deleting individual deposit lines, so we do full replacement
  // The new lines must sum to the same total as the original deposit (bank amount cannot change)
  if (newLines && newLines.length > 0) {
    // Build new lines array (full replacement)
    // If line_id is provided, find existing line and update it (preserves the
    // existing Entity ref unless entity_name/entity_id says otherwise)
    // If line_id is not provided, create a new line
    const currentLines = current.Line || [];
    const currentLinesById = new Map(currentLines.map(l => [l.Id, l]));
    const finalLines: DepositLine[] = [];
    const lineCents: number[] = [];

    for (let i = 0; i < newLines.length; i++) {
      const input = newLines[i];
      const label = `Line ${i + 1}`;
      const amountCents = validateAmount(input.amount, label);
      lineCents.push(amountCents);

      // A Payment-linked line (new links, or an existing line that already has
      // them) is written in the bare shape QBO requires. See linksPayment().
      const inputLinks = toLinkedTxn(input.linked_txn, label);
      const existingForLinks = input.line_id ? currentLinesById.get(input.line_id) : undefined;
      if (input.line_id && !existingForLinks) {
        throw new Error(`Line ID ${input.line_id} not found in deposit`);
      }
      const effectiveLinks = inputLinks ?? existingForLinks?.LinkedTxn;
      if (linksPayment(effectiveLinks)) {
        rejectAccountOrEntityOnPaymentLink(input, label);
        const description = input.description !== undefined ? input.description : existingForLinks?.Description;
        finalLines.push(paymentLinkedLine(toDollars(amountCents), effectiveLinks!, description, input.line_id));
        continue;
      }
      if (!input.account_name) {
        throw new Error(`${label}: account_name is required unless the line is linked to a Payment`);
      }
      const accountName = input.account_name;

      let line: DepositLine;

      if (input.line_id) {
        // Update existing line - preserve Entity ref
        const existing = currentLinesById.get(input.line_id);
        if (!existing) {
          throw new Error(`Line ID ${input.line_id} not found in deposit`);
        }
        // Clone the existing line to preserve Entity (strip read-only fields)
        const existingAny = existing as unknown as Record<string, unknown>;
        const { LineNum, CustomExtensions, ...rest } = existingAny;
        line = rest as unknown as DepositLine;
        line.Amount = toDollars(amountCents);
        line.DepositLineDetail = {
          ...line.DepositLineDetail,
          AccountRef: accountRefFor(acctCache!, accountName),
        };
      } else {
        // Create new line
        line = {
          Amount: toDollars(amountCents),
          DetailType: 'DepositLineDetail',
          DepositLineDetail: {
            AccountRef: accountRefFor(acctCache!, accountName),
          },
        };
      }
      if (inputLinks) {
        line.LinkedTxn = inputLinks;
      }

      if (input.description !== undefined) {
        line.Description = input.description;
      }

      // Entity: absent input leaves the cloned line's Entity alone (the
      // preserve-on-line_id contract), an empty entity_name clears it, and a
      // name/id sets it.
      const entityRef = await resolveEntityInput(client, input, `Line ${i + 1}`);
      if (entityRef === null) {
        delete line.DepositLineDetail!.Entity;
      } else if (entityRef) {
        line.DepositLineDetail!.Entity = toDepositEntity(entityRef);
      }

      finalLines.push(line);
    }

    // Validate that new total matches expected total
    // Use expected_total if provided (for fixing corrupted deposits), otherwise use current total
    const targetTotalCents = expected_total !== undefined
      ? validateAmount(expected_total, "expected_total")
      : toCents(current.TotalAmt || 0);
    const newTotalCents = sumCents(lineCents);

    if (newTotalCents !== targetTotalCents) {
      const diff = toDollars(newTotalCents - targetTotalCents);
      const targetLabel = expected_total !== undefined ? "expected" : "original deposit";
      throw new Error(
        `Line amounts must sum to the ${targetLabel} total. ` +
        `Target: $${toDollars(targetTotalCents).toFixed(2)}, ` +
        `New total: $${toDollars(newTotalCents).toFixed(2)} ` +
        `(difference: $${diff >= 0 ? '+' : ''}${diff.toFixed(2)}). ` +
        (expected_total === undefined ? `The bank deposit amount cannot change.` : '')
      );
    }

    updated.Line = finalLines;
  }

  const qboUrl = buildQboUrl("deposit", "txnId", id);

  if (draft) {
    const previewLines: string[] = [
      'DRAFT - Deposit Edit Preview',
      '',
      `ID: ${id}`,
      `SyncToken: ${current.SyncToken}`,
      '',
      'Changes:',
    ];

    if (txn_date !== undefined) previewLines.push(`  Date: ${current.TxnDate} \u2192 ${txn_date}`);
    if (memo !== undefined) previewLines.push(`  Memo: ${current.PrivateNote || '(none)'} \u2192 ${memo}`);
    if (deposit_to_account !== undefined) {
      const newAcct = (updated.DepositToAccountRef as { name?: string })?.name || deposit_to_account;
      previewLines.push(`  Deposit To: ${current.DepositToAccountRef?.name || '(default)'} \u2192 ${newAcct}`);
    }
    if (department_name !== undefined) {
      const newDept = (updated.DepartmentRef as { name?: string })?.name || department_name;
      previewLines.push(`  Department: ${current.DepartmentRef?.name || '(none)'} \u2192 ${newDept}`);
    }

    if (updated.Line) {
      previewLines.push('');
      previewLines.push(`New Lines (replacing ${current.Line?.length || 0} existing lines):`);
      let lineTotal = 0;
      for (const line of updated.Line as DepositLine[]) {
        const detail = line.DepositLineDetail;
        if (detail) {
          const acctName = detail.AccountRef?.name || detail.AccountRef?.value || '(account)';
          const entityStr = detail.Entity?.name
            ? ` [${detail.Entity.type || 'Entity'}: ${detail.Entity.name}]`
            : '';
          const deptStr = detail.ClassRef?.name ? ` [${detail.ClassRef.name}]` : '';
          const descStr = line.Description ? ` "${line.Description}"` : '';
          previewLines.push(`  ${acctName}: $${line.Amount.toFixed(2)}${entityStr}${deptStr}${descStr}${linkSummary(line.LinkedTxn)}`);
          lineTotal += line.Amount;
        } else if (line.LinkedTxn) {
          const descStr = line.Description ? ` "${line.Description}"` : '';
          previewLines.push(`  (from linked Payment): $${line.Amount.toFixed(2)}${descStr}${linkSummary(line.LinkedTxn)}`);
          lineTotal += line.Amount;
        }
      }
      previewLines.push(`  \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500`);
      if (expected_total !== undefined) {
        previewLines.push(`  Total: $${lineTotal.toFixed(2)} (expected: $${expected_total.toFixed(2)}, current: $${(current.TotalAmt || 0).toFixed(2)})`);
      } else {
        previewLines.push(`  Total: $${lineTotal.toFixed(2)} (must equal original: $${(current.TotalAmt || 0).toFixed(2)})`);
      }
    }

    previewLines.push('');
    previewLines.push('Set draft=false to apply these changes.');

    return {
      content: [{ type: "text", text: previewLines.join('\n') }],
    };
  }

  const result = await promisifyWrite<unknown>((cb) =>
    client.updateDeposit(updated, cb)
  ) as { Id: string; SyncToken: string };

  return {
    content: [{ type: "text", text: formatUpdateResult("Deposit", id, current.SyncToken, result.SyncToken, qboUrl) }],
  };
}
