import type { ReactNode } from "react";
import CompanyAccessBanner from "@/app/company-access-banner";
import AdminNav from "@/app/admin-nav";
import AdminSignOut from "@/app/admin-sign-out";

type AdminPage = "records" | "approvals" | "history" | "settings" | "inspect";

export default function AdminShell({ active, children }: { active: AdminPage; children: ReactNode }) {
  return <div className="app admin-dark">
    <aside className="rail" aria-label="TQA Automatic Upload"><div className="logo">T<span>Q</span></div><div className="rail-line"/><span>TQA UPLOAD</span></aside>
    <main className="workspace">
      <header className="topbar">
        <div className="top-title"><small>TQA AUTOMATIC UPLOAD</small><strong>Review workspace</strong></div>
        <AdminSignOut/>
      </header>
      <div className="workspace-nav"><AdminNav active={active}/></div>
      <CompanyAccessBanner/>
      {children}
    </main>
  </div>;
}
