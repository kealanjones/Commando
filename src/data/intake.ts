/**
 * Intake: paste a meeting record, review what it found, accept what is real.
 *
 * The extraction itself runs in a Supabase Edge Function — the Anthropic key
 * must never reach the browser. This module only calls it and manages the
 * triage that follows.
 */
import { useCallback, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { DEMO, demoExtraction } from '@/lib/demo';
import { keys } from './store';
import { parseProposals, placeItems } from '@/lib/proposalFormat';
import { describeWriteError } from '@/lib/dbError';
import { structureSaved, withoutEmptyTag } from '@/lib/queue';
import { missingColumn } from '@/lib/dbError';
import type { IntakeItem, Section, Task } from '@/lib/types';
import type { RecordKind } from '@/lib/recordKind';

export interface ExtractResult {
  intake_id: string;
  summary: string;
  count: number;
  duplicates: number;
}

/**
 * A proposal as the database holds it. Proposals pasted back from Claude
 * carry extra fields of their own; sent as they are, the database refuses
 * the whole write for naming a column it has not got.
 */
function itemColumns(i: IntakeItem) {
  const { id, intake_id, owner_id, title, kind, context, stream_id, section_id,
          do_now, due, waiting_on, evidence, confidence, duplicate_of, position } = i;
  return { id, intake_id, owner_id, title, kind, context, stream_id, section_id,
           do_now, due, waiting_on, evidence, confidence, duplicate_of, position };
}

export function useExtract() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { text: string; label?: string; meetingDate?: string; kind?: RecordKind }): Promise<ExtractResult> => {
      if (DEMO) return demoExtraction(input.text, input.label);

      // /api/extract ships with the app on Vercel, so it is same-origin: no
      // CORS, no separate deployment, and nothing to install.
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      if (!token) throw new Error('Your session has expired. Sign in again.');

      let res: Response;
      try {
        res = await fetch('/api/extract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            text: input.text, label: input.label, meeting_date: input.meetingDate, kind: input.kind ?? 'notes',
          }),
        });
      } catch {
        throw new Error('Could not reach the server. Check your connection and try again.');
      }

      const payload = (await res.json().catch(() => null)) as (ExtractResult & { error?: string }) | null;

      if (!res.ok) {
        // A 504 with no message is the platform stopping the read for time.
        if (!payload?.error && res.status === 504) {
          throw new Error('That took longer to read than the server allows. Your text is still here: try again, or split it in two.');
        }
        throw new Error(payload?.error ?? `Reading it failed (${res.status}).`);
      }
      if (!payload) throw new Error('The server sent back nothing readable.');
      return payload;
    },
    onSuccess: () => {
      if (!DEMO) void qc.invalidateQueries({ queryKey: ['intake_items'] });
    },
  });
}

/**
 * Bring in proposals pasted back from Claude.
 *
 * Writes the same intake and intake_items rows the Edge Function would,
 * using the ordinary RLS-bound client — so the triage screen, the evidence
 * quotes and the "where did this come from" trail are identical. No function
 * to deploy, no API key anywhere.
 */
export function useImportProposals() {
  const qc = useQueryClient();

  return useMutation({
    mutationFn: async (input: {
      raw: string; label?: string; sections: Section[]; openTasks: Task[];
    }): Promise<ExtractResult & { items: IntakeItem[] }> => {
      const parsed = parseProposals(input.raw);
      const placed = placeItems(parsed.items, input.sections, parsed.duplicateTitles, input.openTasks);

      const now = new Date().toISOString();
      const intakeId = crypto.randomUUID();

      const items: IntakeItem[] = placed.map((p, i) => ({
        ...p,
        id: crypto.randomUUID(),
        intake_id: intakeId,
        owner_id: '',
        status: 'pending' as const,
        task_id: null,
        position: i,
        created_at: now,
      }));

      if (!DEMO) {
        const { data: auth } = await supabase.auth.getUser();
        const owner = auth.user?.id ?? '';
        items.forEach((i) => { i.owner_id = owner; });

        const intakeRow: Record<string, unknown> = {
          id: intakeId,
          owner_id: owner,
          label: input.label?.slice(0, 200) ?? null,
          // The record itself stays in Claude. What is kept here is the
          // proposals and their quotes, which is what the trail needs.
          source_text: '(brought in from Claude)',
          summary: parsed.summary || null,
          status: 'ready',
          model: 'pasted',
          processed_at: now,
        };
        // What Claude wrote for the memory goes in memory_text (0012). A
        // database without that column still takes the meeting, just not
        // the memory.
        let { error: intakeErr } = await supabase.from('intakes').insert(
          parsed.memory ? { ...intakeRow, memory_text: parsed.memory } : intakeRow,
        );
        if (intakeErr && missingColumn(intakeErr)) ({ error: intakeErr } = await supabase.from('intakes').insert(intakeRow));
        if (intakeErr) throw new Error(describeWriteError(intakeErr, 'save that'));

        const { error: itemsErr } = await supabase.from('intake_items').insert(items.map(itemColumns));
        if (itemsErr) throw new Error(describeWriteError(itemsErr, 'save those proposals'));
      }

      qc.setQueryData(['intake_items', intakeId], items);

      return {
        intake_id: intakeId,
        summary: parsed.summary,
        count: items.length,
        duplicates: items.filter((i) => i.duplicate_of).length,
        items,
      };
    },
  });
}

export function useIntakeItems(intakeId: string | null) {
  return useQuery({
    queryKey: ['intake_items', intakeId],
    enabled: Boolean(intakeId),
    queryFn: async (): Promise<IntakeItem[]> => {
      // Proposals pasted in this session are already in the cache under this
      // key; only fetch when they came from somewhere else.
      const cached = (window as unknown as { __demoItems?: IntakeItem[] }).__demoItems;
      if (DEMO) return cached ?? [];
      const { data, error } = await supabase
        .from('intake_items').select('*')
        .eq('intake_id', intakeId!).order('position');
      if (error) throw error;
      return data as IntakeItem[];
    },
    staleTime: 60_000,
  });
}

/**
 * Turn accepted proposals into real tasks.
 *
 * One place, one commit. Everything up to here has been reversible by
 * doing nothing; this is the step that writes.
 */
export function useAcceptItems() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (items: IntakeItem[]) => {
      // A sub-focus made during triage goes through the offline queue; these
      // rows do not. Let it land first, or say why not.
      if (!(await structureSaved())) {
        throw new Error('A new sub-focus has not saved yet (are you offline?). Try again once you are back online.');
      }
      const { data: auth } = DEMO ? { data: { user: { id: 'demo' } } } : await supabase.auth.getUser();
      const now = new Date().toISOString();

      const rows: Task[] = items.map((i) => ({
        id: crypto.randomUUID(),
        owner_id: auth.user?.id ?? '',
        stream_id: i.stream_id!,
        section_id: i.section_id!,
        natural_key: null,           // not seeded content: the seed must never touch it
        title: i.title,
        kind: 'task',
        context: i.context,
        note: null,
        done: false, done_at: null, cleared_at: null, tag: null,
        do_now: i.do_now,
        due: i.due,
        position: 9999,
        user_edited: true,
        touched_at: now,
        reviewed_at: null,
        unclear: false,
        created_at: now, updated_at: now, deleted_at: null,
      }));

      if (!DEMO && rows.length) {
        const { error } = await supabase
          .from('tasks')
          .insert(rows.map((r, n) => withoutEmptyTag({ ...r, intake_item_id: items[n].id })));
        if (error) throw new Error(describeWriteError(error, 'add those to the register'));

        const { error: markErr } = await supabase
          .from('intake_items')
          .upsert(items.map((i, n) => ({ ...itemColumns(i), status: 'accepted' as const, task_id: rows[n].id })));
        // The items are in the register by now. Say so: reading this as
        // "nothing happened" and accepting again would add them twice.
        if (markErr) {
          qc.setQueryData<Task[]>(keys.tasks, (old) => [...(old ?? []), ...rows]);
          void qc.invalidateQueries({ queryKey: keys.tasks });
          throw new Error(
            `${rows.length === 1 ? 'The item was' : `All ${rows.length} items were`} added to the register, but the meeting could not be marked as done `
            + `(${markErr.message}). Do not accept them again, or they will be added twice.`,
          );
        }
      }

      qc.setQueryData<Task[]>(keys.tasks, (old) => [...(old ?? []), ...rows]);
      return rows;
    },
    onSuccess: () => {
      // In fixture mode there is no backend to refetch from, and
      // invalidating would discard the rows just written to the cache.
      if (DEMO) return;
      void qc.invalidateQueries({ queryKey: keys.tasks });
      void qc.invalidateQueries({ queryKey: ['intake_items'] });
    },
  });
}

/**
 * Triage state.
 *
 * Edits live here rather than round-tripping to the database on every
 * keystroke: the whole point of the screen is that nothing is committed
 * until you press the button once.
 */
export function useTriage(initial: IntakeItem[]) {
  const [edits, setEdits] = useState<Record<string, Partial<IntakeItem>>>({});
  const [rejected, setRejected] = useState<Set<string>>(new Set());

  const merged = initial.map((i) => ({ ...i, ...edits[i.id] }));
  const kept = merged.filter((i) => !rejected.has(i.id));
  const placed = kept.filter((i) => i.section_id && i.stream_id);
  const unplaced = kept.filter((i) => !i.section_id || !i.stream_id);

  const edit = useCallback((id: string, patch: Partial<IntakeItem>) => {
    setEdits((e) => ({ ...e, [id]: { ...e[id], ...patch } }));
  }, []);

  const reject = useCallback((id: string) => {
    setRejected((r) => new Set(r).add(id));
  }, []);

  const restore = useCallback((id: string) => {
    setRejected((r) => { const n = new Set(r); n.delete(id); return n; });
  }, []);

  return { merged, kept, placed, unplaced, rejected, edit, reject, restore };
}
