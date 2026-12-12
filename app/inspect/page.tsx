import { requireChatGPTUser } from "@/app/chatgpt-auth";
import { isOwner } from "@/app/access";
import InspectionWizard from "./inspection-wizard";
export const dynamic = "force-dynamic";
export default async function InspectionPage() {
  const user = await requireChatGPTUser("/inspect");
  if (!isOwner(user)) return <main className="access-message"><h1>Access restricted</h1><p>Supervisor sign-in is required.</p></main>;
  return <InspectionWizard/>;
}
