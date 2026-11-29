import { Navigate, NavLink, Route, Routes } from "react-router-dom";
import { Review } from "./Review";
import { Appeals } from "./Appeals";
import { EmptyState } from "../components/ui";
import "./workspace.css";

/** Review (reviewers): findings to confirm or clear, and appeals as a second tab. */
export function ReviewHub() {
  return <>
    <nav className="workspace-tabs" aria-label="Review sections">
      <NavLink end to="/review" className={({ isActive }) => `workspace-tab ${isActive ? "active" : ""}`}>Findings</NavLink>
      <NavLink to="/review/appeals" className={({ isActive }) => `workspace-tab ${isActive ? "active" : ""}`}>Appeals</NavLink>
    </nav>
    <div className="workspace-tab-content">
      <Routes>
        <Route index element={<Review/>}/>
        <Route path="appeals" element={<Appeals/>}/>
        <Route path="findings" element={<Navigate to="/review" replace/>}/>
        <Route path="*" element={<main><EmptyState large title="Page not found" description="Review has Findings and Appeals."/></main>}/>
      </Routes>
    </div>
  </>;
}
