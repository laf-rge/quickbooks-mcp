// Deposit lines that draw from an existing Payment (clearing Undeposited Funds).
//
// QBO wants a Payment-linked deposit line in a bare shape: Amount, optional
// Description, LinkedTxn, and nothing else. A DetailType or AccountRef on such a
// line makes QBO either reject it or quietly drop the link, so these tests pin
// the exact payload.

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { clearLookupCache } from "../../src/client/index.js";
import { handleCreateDeposit, handleEditDeposit, handleGetDeposit } from "../../src/tools/handlers/deposit.js";

type Callback<T> = (err: unknown, result: T) => void;

const ACCOUNTS = [
  { Id: "10", Name: "Checking", FullyQualifiedName: "Checking", AcctNum: "1000", AccountType: "Bank" },
  { Id: "13", Name: "Sales", FullyQualifiedName: "Sales", AcctNum: "4000" },
  { Id: "14", Name: "Bank Fees", FullyQualifiedName: "Bank Fees", AcctNum: "6100" },
];

const DEPOSIT_WITH_PAYMENT_LINE = {
  Id: "500",
  SyncToken: "0",
  TxnDate: "2026-01-15",
  TotalAmt: 100.0,
  DepositToAccountRef: { value: "10", name: "Checking" },
  Line: [
    {
      Id: "1",
      LineNum: 1,
      Amount: 100.0,
      LinkedTxn: [{ TxnId: "900", TxnType: "Payment", TxnLineId: "0" }],
    },
  ],
};

function fakeClient(entity?: Record<string, unknown>) {
  const sent = { created: [] as unknown[], updated: [] as unknown[] };
  const list = <T>(key: string, rows: T[]) => ({ QueryResponse: { [key]: rows } });
  const client = {
    findAccounts: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Account", ACCOUNTS)),
    findDepartments: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Department", [])),
    findVendors: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Vendor", [])),
    findCustomers: (_c: unknown, cb: Callback<unknown>) => cb(null, list("Customer", [])),
    getDeposit: (_id: string, cb: Callback<unknown>) => cb(null, entity),
    createDeposit: (body: unknown, cb: Callback<unknown>) => {
      sent.created.push(body);
      cb(null, { Id: "501" });
    },
    updateDeposit: (body: unknown, cb: Callback<unknown>) => {
      sent.updated.push(body);
      cb(null, { Id: "500", SyncToken: "1" });
    },
  } as unknown as QuickBooks;
  return { client, sent };
}

type Line = Record<string, unknown>;
const linesOf = (body: unknown): Line[] => (body as { Line: Line[] }).Line;

beforeEach(() => clearLookupCache());

describe("create_deposit linked_txn", () => {
  it("writes a Payment-linked line with no DetailType or DepositLineDetail", async () => {
    const { client, sent } = fakeClient();
    await handleCreateDeposit(client, {
      deposit_to_account: "1000",
      txn_date: "2026-01-20",
      draft: false,
      lines: [
        { amount: 100, linked_txn: [{ txn_id: "900", txn_type: "Payment" }] },
        { amount: -2.5, account_name: "6100", description: "Fee" },
      ],
    });
    const [linked, fee] = linesOf(sent.created[0]);
    assert.deepEqual(linked, { Amount: 100, LinkedTxn: [{ TxnId: "900", TxnType: "Payment" }] });
    assert.equal(fee.DetailType, "DepositLineDetail");
    assert.equal(fee.LinkedTxn, undefined);
  });

  it("rejects an account on a Payment-linked line instead of dropping the link", async () => {
    const { client } = fakeClient();
    await assert.rejects(
      handleCreateDeposit(client, {
        deposit_to_account: "1000",
        txn_date: "2026-01-20",
        draft: false,
        lines: [{ amount: 100, account_name: "4000", linked_txn: [{ txn_id: "900", txn_type: "Payment" }] }],
      }),
      /takes its account and customer from the Payment/
    );
  });

  it("keeps the normal shape and adds LinkedTxn for non-Payment links", async () => {
    const { client, sent } = fakeClient();
    await handleCreateDeposit(client, {
      deposit_to_account: "1000",
      txn_date: "2026-01-20",
      draft: false,
      lines: [{ amount: 50, account_name: "4000", linked_txn: [{ txn_id: "77", txn_type: "JournalEntry" }] }],
    });
    const [line] = linesOf(sent.created[0]);
    assert.equal(line.DetailType, "DepositLineDetail");
    assert.deepEqual(line.LinkedTxn, [{ TxnId: "77", TxnType: "JournalEntry" }]);
  });

  it("rejects an empty or malformed linked_txn", async () => {
    const { client } = fakeClient();
    await assert.rejects(
      handleCreateDeposit(client, {
        deposit_to_account: "1000", txn_date: "2026-01-20", draft: false,
        lines: [{ amount: 1, account_name: "4000", linked_txn: [] }],
      }),
      /non-empty array/
    );
    await assert.rejects(
      handleCreateDeposit(client, {
        deposit_to_account: "1000", txn_date: "2026-01-20", draft: false,
        lines: [{ amount: 1, account_name: "4000", linked_txn: [{ txn_id: "", txn_type: "Payment" }] }],
      }),
      /needs both txn_id and txn_type/
    );
  });

  it("shows the link in the draft preview", async () => {
    const { client } = fakeClient();
    const out = await handleCreateDeposit(client, {
      deposit_to_account: "1000", txn_date: "2026-01-20",
      lines: [{ amount: 100, linked_txn: [{ txn_id: "900", txn_type: "Payment" }] }],
    });
    assert.match(out.content[0].text, /\(from linked Payment\): \$100\.00 \(linked: Payment #900\)/);
  });
});

describe("edit_deposit linked_txn", () => {
  it("keeps an existing Payment-linked line bare when it is repriced by line_id", async () => {
    const { client, sent } = fakeClient(structuredClone(DEPOSIT_WITH_PAYMENT_LINE));
    await handleEditDeposit(client, {
      id: "500",
      draft: false,
      expected_total: 100,
      lines: [{ line_id: "1", amount: 100, description: "Dues" }],
    });
    const [line] = linesOf(sent.updated[0]);
    assert.deepEqual(line, {
      Id: "1",
      Amount: 100,
      Description: "Dues",
      LinkedTxn: [{ TxnId: "900", TxnType: "Payment", TxnLineId: "0" }],
    });
  });

  it("adds a new Payment-linked line without needing account_name", async () => {
    const { client, sent } = fakeClient(structuredClone(DEPOSIT_WITH_PAYMENT_LINE));
    await handleEditDeposit(client, {
      id: "500",
      draft: false,
      expected_total: 150,
      lines: [
        { line_id: "1", amount: 100 },
        { amount: 50, linked_txn: [{ txn_id: "901", txn_type: "Payment" }] },
      ],
    });
    const lines = linesOf(sent.updated[0]);
    assert.deepEqual(lines[1], { Amount: 50, LinkedTxn: [{ TxnId: "901", TxnType: "Payment" }] });
  });

  it("still requires account_name on a line with no Payment link", async () => {
    const { client } = fakeClient(structuredClone(DEPOSIT_WITH_PAYMENT_LINE));
    await assert.rejects(
      handleEditDeposit(client, {
        id: "500", draft: false, expected_total: 150,
        lines: [{ line_id: "1", amount: 100 }, { amount: 50 }],
      }),
      /account_name is required unless the line is linked to a Payment/
    );
  });
});

describe("get_deposit linked_txn", () => {
  it("lists Payment-linked lines that have no DepositLineDetail", async () => {
    const { client } = fakeClient(structuredClone(DEPOSIT_WITH_PAYMENT_LINE));
    const out = await handleGetDeposit(client, { id: "500" });
    assert.match(out.content[0].text, /Line 1: \$100\.00 \(linked: Payment #900\)/);
  });
});
