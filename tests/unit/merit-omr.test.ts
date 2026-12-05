import { describe, it, expect } from 'vitest';
import { buildMerit } from '../../src/services/result/merit.ts';
import { drawSheet, readSheet, simulateResponses, CorruptSheetError } from '../../src/common/omr.ts';
import { generateKey } from '../../src/common/domain.ts';
import { upcast, downcastCandidateRegistered } from '../../src/common/events.ts';

describe('merit list', () => {
  const e = (roll: string, normalised: number, wrong: number, dob: string, deptCode = 'DEP01') => ({ candidateId: roll, rollNumber: roll, normalised, wrong, dob, deptCode });
  it('ranks by normalised marks, then fewer wrong answers, then earlier date of birth', () => {
    const { rows } = buildMerit([e('1', 80, 5, '2000-01-01'), e('2', 90, 9, '2001-01-01'), e('3', 80, 3, '2002-01-01'), e('4', 80, 3, '1999-05-05')], new Map());
    expect(rows.map((r) => r.entry.rollNumber)).toEqual(['2', '4', '3', '1']);
  });
  it('fills each department\'s vacancies in merit order', () => {
    const { rows } = buildMerit([e('1', 50, 0, '2000-01-01', 'A'), e('2', 60, 0, '2000-01-01', 'A'), e('3', 40, 0, '2000-01-01', 'B')], new Map([['A', 1], ['B', 1]]));
    expect(rows.filter((r) => r.selectedDept).map((r) => r.entry.rollNumber)).toEqual(['2', '3']);
  });
  it('the checksum is independent of input order', () => {
    const list = [e('1', 50, 1, '2000-01-01'), e('2', 50, 1, '2000-01-02'), e('3', 70, 0, '2000-01-01')];
    expect(buildMerit(list, new Map()).checksum).toBe(buildMerit([...list].reverse(), new Map()).checksum);
  });
});

describe('OMR sheets', () => {
  it('reads back exactly what was drawn', () => {
    const resp = simulateResponses(1, '26000123', generateKey(1, 3));
    const r = readSheet(drawSheet({ rollNumber: '26000123', shift: 3, responses: resp }));
    expect(r).toMatchObject({ rollNumber: '26000123', shift: 3, issues: [] });
    expect(r.responses).toEqual(resp);
  });
  it('faint marks need a human; a reviewer reading them as intended recovers the answers', () => {
    const resp = Array(150).fill('A');
    const png = drawSheet({ rollNumber: '26000001', shift: 1, responses: resp, ambiguous: [4, 9] });
    expect(readSheet(png).ambiguousQuestions).toEqual([4, 9]);
    expect(readSheet(png, { ambiguousAsFilled: true }).responses).toEqual(resp);
  });
  it('a truncated image is detected as corrupt', () => {
    const png = drawSheet({ rollNumber: '26000001', shift: 1, responses: Array(150).fill('') });
    expect(() => readSheet(png.subarray(0, 300))).toThrow(CorruptSheetError);
  });
});

describe('event versioning', () => {
  it('upcasts candidate.registered v1 to v2 and back without losing data', () => {
    const v1 = { candidateId: 'x', rollNumber: '26000001', name: 'A B', phone: '9999999999', dob: '2000-01-01' };
    const v2 = upcast('candidate.registered', 1, v1, 2);
    expect(v2).toMatchObject({ fullName: 'A B', contact: { phone: '9999999999' } });
    expect(downcastCandidateRegistered(v2)).toMatchObject(v1);
  });
});
