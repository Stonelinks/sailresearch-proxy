<script lang="ts">
  import { onMount } from "svelte";
  import { graphql } from "$houdini";

  let days = $state(7);
  const Usage = graphql(`
    query Usage($days: Int!) {
      usage(days: $days) {
        caller
        model
        requests
        failed
        unmetered
        input
        cached
        output
      }
    }
  `);
  let rows = $derived($Usage.data?.usage ?? []);
  let loading = $derived($Usage.fetching);
  let error = $derived($Usage.errors?.[0]?.message ?? "");
  const tokens = (n: number) => n.toLocaleString();

  onMount(() => Usage.fetch({ variables: { days } }));
  function select(value: number) {
    days = value;
    Usage.fetch({ variables: { days } });
  }
</script>

<div class="flex flex-col gap-5">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div>
      <h2 class="text-xl font-semibold tracking-tight">Usage</h2>
      <p class="text-sm text-slate-500 dark:text-slate-400">By caller and model</p>
    </div>
    <div class="flex gap-2" aria-label="Usage period">
      <button class="rounded-md border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-sm {days === 7 ? 'bg-sky-500/10 text-sky-600 dark:text-sky-400' : ''}" onclick={() => select(7)}>Last 7 days</button>
      <button class="rounded-md border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-sm {days === 30 ? 'bg-sky-500/10 text-sky-600 dark:text-sky-400' : ''}" onclick={() => select(30)}>Last 30 days</button>
    </div>
  </div>

  {#if loading}
    <p class="py-12 text-center text-sm text-slate-500">Loading usage…</p>
  {:else if error}
    <p class="py-12 text-center text-sm text-red-500">Failed to load usage: {error}</p>
  {:else if rows.length === 0}
    <div class="rounded-lg border border-dashed border-slate-200 dark:border-slate-700 py-14 text-center">
      <p class="font-medium">No usage in this period.</p>
      <p class="mt-1 text-sm text-slate-500">Inference counters will appear here after requests complete.</p>
    </div>
  {:else}
    <div class="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
      <table class="w-full border-collapse text-sm">
        <thead class="bg-slate-100/60 dark:bg-slate-900 text-left text-xs uppercase text-slate-500">
          <tr><th class="p-3">Caller</th><th class="p-3">Model</th><th class="p-3 text-right">Requests</th><th class="p-3 text-right">Failed</th><th class="p-3 text-right">Unmetered</th><th class="p-3 text-right">Input</th><th class="p-3 text-right">Cached</th><th class="p-3 text-right">Output</th></tr>
        </thead>
        <tbody>
          {#each rows as row}
            <tr class="border-t border-slate-100 dark:border-slate-800">
              <td class="p-3 font-mono text-xs">{row.caller ?? "unidentified"}</td><td class="p-3">{row.model}</td><td class="p-3 text-right">{row.requests}</td><td class="p-3 text-right">{row.failed}</td><td class="p-3 text-right">{row.unmetered}</td><td class="p-3 text-right">{tokens(row.input)}</td><td class="p-3 text-right">{tokens(row.cached)}</td><td class="p-3 text-right">{tokens(row.output)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
  <p class="text-xs text-slate-500 dark:text-slate-400">The proxy stores only request counts, timing, and token totals; prompts and replies are not stored here. Sail stores all requests.</p>
</div>
