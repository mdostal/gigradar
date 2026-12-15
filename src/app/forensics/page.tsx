import { getMarketForensicsReport } from "@/lib/store/market-forensics";
import { ForensicsView } from "./forensics-view";

export const dynamic = "force-dynamic";

export default function ForensicsPage() {
  const report = getMarketForensicsReport();
  return <ForensicsView initialReport={report} />;
}
