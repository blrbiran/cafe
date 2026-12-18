import { useT } from "../i18n.ts";
import { partyLabel } from "../outcome.ts";
import { hashFor } from "../route.ts";
import { loadMoreInbox, useStore } from "../store.ts";
import { Empty, PageHeader } from "../ui/bits.tsx";
import { ThreadCard } from "./Feed.tsx";

/**
 * Spec 2026-12-19 one person §4.4: what is this viewer's — the questions it can answer now (each
 * links to its conversation, where the answer form is), then the conversations it started, across
 * channels. The daemon chooses both by this browser's owner credential (`/api/inbox`).
 */
export function MinePage() {
  const t = useT();
  const inbox = useStore((s) => s.inbox);
  const agents = useStore((s) => s.agents);
  if (inbox?.keyless) {
    return (
      <>
        <PageHeader title={t.mineTitle} sub={t.mineSub} />
        <div className="well px-4 py-3 text-sm" role="note">{t.mineKeyless}</div>
      </>
    );
  }
  if (!inbox) {
    return (
      <>
        <PageHeader title={t.mineTitle} sub={t.mineSub} />
        <div className="hint">{t.loading}</div>
      </>
    );
  }
  const asked = inbox.questions.length + (inbox.questionsOmitted ?? 0);
  return (
    <>
      <PageHeader title={t.mineTitle} sub={t.mineSub} />
      <section className="flex flex-col gap-2.5" aria-label={t.mineQuestions(asked)}>
        <h2 className="section-cap">{t.mineQuestions(asked)}</h2>
        {inbox.questions.length === 0 ? <Empty>{t.mineQuestionsNone}</Empty> : inbox.questions.map(({ parent, question }) => (
          <article key={question.threadId} className="card flex flex-col gap-1.5 px-4 py-3">
            <div className="text-sm text-muted">{t.mineAskedBy(partyLabel(question.from, agents, question))}</div>
            <div className="prose-text text-fg-strong">{(question.clarification?.question ?? question.summary).split("\n")[0]}</div>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="text-muted">{t.mineInConversation(parent.summary)}</span>
              <a className="btn-sm" href={hashFor({ page: "thread", threadId: parent.threadId, channel: parent.channel ?? "default" })}>{t.mineAnswerIt}</a>
            </div>
          </article>
        ))}
        {!!inbox.questionsOmitted && <p className="hint text-sm">{t.mineQuestionsOmitted(inbox.questionsOmitted)}</p>}
      </section>
      <section className="flex flex-col gap-2.5" aria-label={t.mineThreads}>
        <h2 className="section-cap">{t.mineThreads}</h2>
        {inbox.threads.length === 0 && !inbox.hasMore ? <Empty>{t.mineThreadsNone}</Empty> : inbox.threads.map((meta) => <ThreadCard key={meta.threadId} meta={meta} filter="all" />)}
        {inbox.partial && <p className="hint text-sm">{t.minePartial}</p>}
        {inbox.hasMore && (
          <button type="button" className="btn-sm self-start" aria-busy={inbox.loadingMore} disabled={inbox.loadingMore} onClick={() => void loadMoreInbox()}>{t.mineLoadMore}</button>
        )}
      </section>
    </>
  );
}
