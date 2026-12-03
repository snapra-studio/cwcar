import { HistoryView } from "@/components/bridal/history-view"
import { viewerPage } from "@/lib/server/guard"

export default async function Page() {
  await viewerPage()
  return <HistoryView />
}
