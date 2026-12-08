// Ticket workflow (audit P1-3, P2-9): the stage → role matrix the ticket page uses to show Advance /
// Reject is the one the API enforces (frontend lib/ticketWorkflow.ts and backend
// models/ticketWorkflow.ts share a text-identical section and agree for every role × stage), and
// document links are rendered only for http / https URLs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fe from '../src/lib/ticketWorkflow.ts';
import * as be from '../../backend/src/models/ticketWorkflow.ts';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

/** Body of the "Shared with …" section: from after its marker line to the next section marker or the end. */
function sharedSection(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => l.startsWith('// ─── Shared with'));
  assert.ok(start >= 0, 'shared section marker');
  const next = lines.findIndex((l, i) => i > start && l.startsWith('// ─── '));
  return lines.slice(start + 1, next > start ? next : lines.length).join('\n').trim();
}

const ROLES = [
  'admin', 'super_admin', 'manager', 'ews', 'ows', 'wua', 'survey', 'supervisor', 'billing', 'quality_assurance',
  'executive_mechanic', 'executive_electrical', 'executive_civil', 'communication', 'dfm', 'operator', 'engineer', '', undefined, null,
];

describe('one workflow matrix for the ticket page and the API', () => {
  test('the shared sections are text-identical', () => {
    const front = sharedSection(src('../src/lib/ticketWorkflow.ts'));
    const back = sharedSection(src('../../backend/src/models/ticketWorkflow.ts'));
    assert.ok(front.includes('export const STAGE_ACTION_ROLES'), 'matrix in the shared section');
    assert.ok(front.includes('export function canActAtStage'), 'rule in the shared section');
    assert.equal(front, back);
  });

  test('same data and the same answer for every role × stage', () => {
    for (const key of ['TICKET_STAGES', 'TERMINAL_STAGES', 'NEXT_STAGE', 'STAGE_ACTION_ROLES', 'ROLE_VISIBLE_STAGES', 'MAX_DOCUMENT_URL_LENGTH']) {
      assert.deepEqual(fe[key], be[key], key);
    }
    for (const role of ROLES) {
      for (const stage of [...fe.TICKET_STAGES, 'unknown', '', undefined]) {
        assert.equal(fe.canActAtStage(role, stage), be.canActAtStage(role, stage), `${role} @ ${stage}`);
      }
      assert.deepEqual([...fe.visibleStagesFor(role)], [...be.visibleStagesFor(role)], `visible: ${role}`);
    }
  });

  test('the matrix: manager / ews / ows at manager, billing at billing, super_admin = admin', () => {
    for (const role of ['admin', 'manager', 'ews', 'ows']) assert.equal(fe.canActAtStage(role, 'manager'), true, role);
    for (const role of ['supervisor', 'executive_mechanic', 'billing']) assert.equal(fe.canActAtStage(role, 'manager'), false, role);
    assert.equal(fe.canActAtStage('billing', 'billing'), true);
    assert.equal(fe.canActAtStage('supervisor', 'supervisor'), true);
    assert.equal(fe.canActAtStage('supervisor', 'draft'), false, 'the old page let supervisors act at draft; the API never did');
    assert.equal(fe.canActAtStage('ews', 'executive'), false, 'the old page let ews act at executive; the API never did');
    for (const stage of fe.TICKET_STAGES) {
      assert.equal(fe.canActAtStage('super_admin', stage), fe.canActAtStage('admin', stage), stage);
    }
    for (const role of ROLES) {
      assert.equal(fe.canActAtStage(role, 'completed'), false);
      assert.equal(fe.canActAtStage(role, 'rejected'), false);
    }
  });

  test('the ticket page and the API both use the shared rule (no local matrices)', () => {
    const page = src('../src/app/tickets/[id]/page.tsx');
    assert.match(page, /import \{ canActAtStage, safeDocumentHref \} from '@\/lib\/ticketWorkflow';/);
    assert.match(page, /const canAdvance = canActAtStage\(role, ticket\.stage\);/);
    assert.match(page, /const canReject = canAdvance;/);
    assert.doesNotMatch(page, /STAGE_ADVANCE_ROLES|STAGE_REJECT_ROLES/);
    assert.doesNotMatch(page, /allowed\.includes\(role\) \|\| isAdmin/, 'admin is not a blanket override any more');

    const controller = src('../../backend/src/controllers/ticketController.ts');
    assert.match(controller, /from '\.\.\/models\/ticketWorkflow'/);
    assert.equal(controller.match(/if \(!canActAtStage\(role, stage\)\)/g)?.length, 2, 'advance and reject');
    assert.doesNotMatch(controller, /STAGE_ROLES|ROLE_STAGES/);
  });
});

describe('ticket document links: http / https only', () => {
  test('isSafeDocumentUrl is shared and refuses script / data / relative URLs', () => {
    for (const url of ['https://files.example.com/a.pdf', 'http://10.0.0.5/x', ' https://x.y/z ']) {
      assert.equal(fe.isSafeDocumentUrl(url), true, url);
      assert.equal(be.isSafeDocumentUrl(url), true, url);
    }
    for (const url of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<b>x</b>',
      'vbscript:x', 'file:///c:/x', '/uploads/a.pdf', '//evil.example.com', 'mailto:a@b.c', '', null, undefined, 7]) {
      assert.equal(fe.isSafeDocumentUrl(url), false, String(url));
      assert.equal(be.isSafeDocumentUrl(url), false, String(url));
    }
  });

  test('safeDocumentHref: the trimmed URL for http(s), otherwise null', () => {
    assert.equal(fe.safeDocumentHref('  https://x.y/report.pdf '), 'https://x.y/report.pdf');
    assert.equal(fe.safeDocumentHref('javascript:alert(document.cookie)'), null);
    assert.equal(fe.safeDocumentHref('data:text/html;base64,PHNjcmlwdD4='), null);
    assert.equal(fe.safeDocumentHref(undefined), null);
  });

  test('the ticket page renders document links only through DocumentLink (safeDocumentHref)', () => {
    const page = src('../src/app/tickets/[id]/page.tsx');
    assert.match(page, /function DocumentLink\(/);
    assert.match(page, /const href = safeDocumentHref\(url\);/);
    assert.match(page, /<a href=\{href\} target="_blank" rel="noopener noreferrer"/);
    assert.match(page, /<DocumentLink url=\{e\.docUrl\}/, 'timeline');
    assert.match(page, /<DocumentLink url=\{doc\.url\}/, 'documents tab');
    assert.doesNotMatch(page, /href=\{(e\.docUrl|doc\.url|[a-zA-Z.]*documentUrl)\}/, 'no raw document URL in an href');
  });

  test('the API validates stored links with the same function', () => {
    const controller = src('../../backend/src/controllers/ticketController.ts');
    assert.match(controller, /if \(hasUrl && !isSafeDocumentUrl\(documentUrl\)\) return invalidUrl\(res, 'documentUrl'\);/);
    assert.match(controller, /if \(!isSafeDocumentUrl\(url\)\) return invalidUrl\(res, 'Document URL'\);/);
  });
});
