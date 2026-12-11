import type { ReactElement, ReactNode } from "react";
import { ReorderPage } from "./pages/inventory/ReorderPage";
import { ReturnsPage } from "./pages/inventory/ReturnsPage";
import { StockReportsPage } from "./pages/inventory/StockReportsPage";
import { Navigate, Route, Routes } from "react-router";
import { Button, Spinner } from "./components/ui";
import { Layout } from "./components/Layout";
import { opens, type ScreenPath } from "./components/nav";
import { useAuth } from "./lib/auth";
import { ConnectPage } from "./pages/ConnectPage";
import { CustomerPage } from "./pages/CustomerPage";
import { CustomersPage } from "./pages/CustomersPage";
import { DashboardPage } from "./pages/DashboardPage";
import { DocumentPage } from "./pages/DocumentPage";
import { DocumentsPage } from "./pages/DocumentsPage";
import { GaragePage } from "./pages/GaragePage";
import { LoginPage } from "./pages/LoginPage";
import { NoAccessPage } from "./pages/NoAccessPage";
import { SettingsHome } from "./pages/settings/SettingsHome";
import { SettingsSectionPage } from "./pages/settings/SettingsSectionPage";
import { SetupPage } from "./pages/SetupPage";
import { VehiclesPage } from "./pages/VehiclesPage";
import { PartPage } from "./pages/PartPage";
import { PartsPage } from "./pages/PartsPage";
import { PurchaseOrderPage } from "./pages/PurchaseOrderPage";
import { PurchaseOrdersPage } from "./pages/PurchaseOrdersPage";
import { SuppliersPage } from "./pages/SuppliersPage";
import { AccountsPage } from "./pages/books/AccountsPage";
import { BooksHome } from "./pages/books/BooksHome";
import { HealthPage } from "./pages/books/HealthPage";
import { KnowledgePage } from "./pages/KnowledgePage";
import { VatReturnPage } from "./pages/books/VatReturnPage";
import { AssetPage } from "./pages/books/AssetPage";
import { AssetsPage } from "./pages/books/AssetsPage";
import { JournalEditor } from "./pages/books/JournalEditor";
import { JournalsPage, JournalView } from "./pages/books/JournalsPage";
import { ReportPage } from "./pages/books/ReportPage";
import { AgingPage } from "./pages/AgingPage";
import { PromoReportPage } from "./pages/PromoReportPage";
import { BillsPage } from "./pages/payables/BillsPage";
import { BillEditorPage } from "./pages/payables/BillEditor";
import { ExpenseEditorPage } from "./pages/payables/ExpenseEditor";
import { PaymentsMadePage } from "./pages/payables/PaymentsMadePage";
import { EmployeePage } from "./pages/payroll/EmployeePage";
import { EmployeesPage } from "./pages/payroll/EmployeesPage";
import { PayrollPage } from "./pages/payroll/PayrollPage";
import { PayrollRunPage } from "./pages/payroll/PayrollRunPage";
import { SettlementPage } from "./pages/payroll/SettlementPage";
import { ExpensesPage } from "./pages/payables/ExpensesPage";
import { MoneyPage } from "./pages/payables/MoneyPage";
import { PayablesAgingPage } from "./pages/payables/PayablesAgingPage";
import { ReconcilePage } from "./pages/payables/ReconcilePage";
import { SupplierPage } from "./pages/payables/SupplierPage";
import { ReceiptsPage } from "./pages/ReceiptsPage";

export function App() {
  const auth = useAuth();
  const { state, roleless, retry, startConnect } = auth;
  const main = window.ffgp?.mainComputer;

  if (state.phase === "loading") {
    return (
      <div className="flex h-full items-center justify-center text-zinc-500">
        <Spinner className="size-6" />
      </div>
    );
  }
  if (state.phase === "offline") {
    return (
      <Notice
        title={main ? "Can't reach the main computer" : "Can't reach the garage server"}
        actions={
          <>
            <Button variant="primary" onClick={retry}>Try again</Button>
            {main && <Button onClick={startConnect}>Connect to a different main computer</Button>}
          </>
        }
      >
        {main
          ? <>This PC works through <b>{main.garageName || "the garage"}</b>'s main computer at <b>{main.host}</b>. Check that it is switched on, the app is open on it, and both PCs are on the same network.</>
          : <>{state.message}.</>}
      </Notice>
    );
  }
  if (state.phase === "unpaired") {
    return (
      <Notice title="This PC is no longer connected" actions={<Button variant="primary" onClick={startConnect}>Connect again</Button>}>
        The owner removed this PC from {main?.garageName || "the garage"}'s main computer, or the main computer was set up again. Ask the owner for a new pairing code.
      </Notice>
    );
  }
  if (state.phase === "garage") return <GaragePage error={state.error} />;
  if (state.phase === "connect") return <ConnectPage />;
  if (state.phase === "setup") return <SetupPage />;
  if (state.phase === "signed-out") return <LoginPage />;

  // An old main computer doesn't send what the user's role allows: nothing would open, so say what to do.
  if (!Array.isArray(state.user.permissions)) {
    return (
      <Notice title="Update the main computer to the latest version" actions={<Button onClick={() => void auth.signOut()}>Sign out</Button>}>
        {main ? <>This PC is newer than <b>{main.garageName || "the garage"}</b>'s main computer. Update the app on the main computer, then sign in again.</> : <>The garage server is older than this app. Update it, then sign in again.</>}
      </Notice>
    );
  }
  // A user whose role was removed: the Dashboard's notice, and nothing else, until the Owner gives them a role.
  if (roleless) {
    return (
      <Layout>
        <Routes>
          <Route path="*" element={<NoAccessPage roleless />} />
        </Routes>
      </Layout>
    );
  }

  /** A screen the user's role opens; otherwise the refusal (the menu doesn't offer it, but a link or address might). */
  const screen = (path: ScreenPath, element: ReactElement) => <Route path={path} element={opens(path, auth) ? element : <NoAccessPage />} />;

  return (
    <Layout>
      <Routes>
        <Route path="/" element={<DashboardPage />} />
        {screen("/estimates", <DocumentsPage type="estimate" />)}
        {screen("/jobcards", <DocumentsPage type="jobcard" />)}
        {screen("/invoices", <DocumentsPage type="invoice" />)}
        {screen("/credit-notes", <DocumentsPage type="credit_note" />)}
        {screen("/receipts", <ReceiptsPage />)}
        {screen("/reports/aging", <AgingPage />)}
        {screen("/reports/promo-codes", <PromoReportPage />)}
        {screen("/employees", <EmployeesPage />)}
        {screen("/employees/:id", <EmployeePage />)}
        {screen("/employees/:id/settlement", <SettlementPage />)}
        {screen("/payroll", <PayrollPage />)}
        {screen("/payroll/:id", <PayrollRunPage />)}
        {screen("/bills", <BillsPage />)}
        {screen("/bills/new", <BillEditorPage key="new" />)}
        {screen("/bills/:id/edit", <BillEditorPage key="edit" />)}
        {screen("/expenses", <ExpensesPage />)}
        {screen("/expenses/new", <ExpenseEditorPage key="new" />)}
        {screen("/expenses/:id/edit", <ExpenseEditorPage key="edit" />)}
        {screen("/payments-made", <PaymentsMadePage />)}
        {screen("/bank", <MoneyPage />)}
        {screen("/bank/:id/reconcile", <ReconcilePage />)}
        {screen("/suppliers/:id", <SupplierPage />)}
        {screen("/reports/payables-aging", <PayablesAgingPage />)}
        {screen("/books", <BooksHome />)}
        {screen("/books/trial-balance", <ReportPage key="tb" kind="trial-balance" />)}
        {screen("/books/profit-loss", <ReportPage key="pl" kind="profit-loss" />)}
        {screen("/books/balance-sheet", <ReportPage key="bs" kind="balance-sheet" />)}
        {screen("/books/ledger", <ReportPage key="gl" kind="ledger" />)}
        {screen("/books/journals", <JournalsPage />)}
        {screen("/books/journals/new", <JournalEditor key="new" />)}
        {screen("/books/journals/:id", <JournalView />)}
        {screen("/books/drafts/:id", <JournalEditor key="draft" opening />)}
        {screen("/books/manual/:id/edit", <JournalEditor key="manual" />)}
        {screen("/books/opening", <JournalEditor key="opening" opening />)}
        {screen("/books/accounts", <AccountsPage />)}
        {screen("/books/health", <HealthPage />)}
        {screen("/books/vat", <VatReturnPage />)}
        {screen("/books/assets", <AssetsPage />)}
        {screen("/books/assets/:id", <AssetPage />)}
        {/* Documents: checked by their type where they open. */}
        <Route path="/documents/new/:type" element={<DocumentPage />} />
        <Route path="/documents/:id" element={<DocumentPage />} />
        <Route path="/knowledge" element={<KnowledgePage />} />
        <Route path="/knowledge/:slug" element={<KnowledgePage />} />
        {screen("/customers", <CustomersPage />)}
        {screen("/customers/:id", <CustomerPage />)}
        {screen("/vehicles", <VehiclesPage />)}
        {screen("/parts", <PartsPage />)}
        {screen("/parts/:id", <PartPage />)}
        {screen("/suppliers", <SuppliersPage />)}
        {screen("/purchase-orders", <PurchaseOrdersPage />)}
        {screen("/reorder", <ReorderPage />)}
        {screen("/returns", <ReturnsPage />)}
        {screen("/reports/stock", <StockReportsPage />)}
        {screen("/purchase-orders/new", <PurchaseOrderPage />)}
        {screen("/purchase-orders/:id", <PurchaseOrderPage />)}
        {screen("/users", <Navigate to="/settings/users" replace />)}
        {screen("/settings", <SettingsHome />)}
        {/* Each section is checked by its tile (Users & roles, the activity log and integrations are the Owner's). */}
        <Route path="/settings/:section" element={<SettingsSectionPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  );
}

function Notice({ title, children, actions }: { title: string; children: ReactNode; actions: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="text-lg font-semibold">{title}</div>
      <div className="max-w-md text-sm text-zinc-500">{children}</div>
      <div className="mt-2 flex gap-2">{actions}</div>
    </div>
  );
}
