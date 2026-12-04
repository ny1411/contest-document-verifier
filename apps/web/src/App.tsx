import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { LayoutShell } from "./components/LayoutShell";
import { SmoothScroll } from "./components/SmoothScroll";
import { DocumentDetailPage } from "./pages/DocumentDetailPage";
import { DocumentsPage } from "./pages/DocumentsPage";
import { UploadPage } from "./pages/UploadPage";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000,
      refetchOnWindowFocus: true
    }
  }
});

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <MotionConfig reducedMotion="user">
        <SmoothScroll>
          <BrowserRouter>
            <LayoutShell>
              <Routes>
                <Route path="/" element={<DocumentsPage />} />
                <Route path="/upload" element={<UploadPage />} />
                <Route path="/documents/:id" element={<DocumentDetailPage />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </LayoutShell>
          </BrowserRouter>
        </SmoothScroll>
      </MotionConfig>
    </QueryClientProvider>
  );
}
