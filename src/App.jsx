import React from 'react';
import { BrowserRouter as Router, Routes, Route, Link } from 'react-router-dom';
import Home from './pages/Home';
import AdminDashboard from './pages/AdminDashboard';
import CreateQuote from './pages/CreateQuote';
import Login from './pages/Login';
import SharedQuote from './pages/SharedQuote';
import SharedPackage from './pages/SharedPackage';
import SharedEvent from './pages/SharedEvent';
import SharedLottery from './pages/SharedLottery';
import ReviewsPage from './pages/ReviewsPage';
import Catalog from './pages/Catalog';
import { Lock } from 'lucide-react';
import './styles/index.css';
import { InstallPromptProvider } from './context/InstallPromptContext';
import { AdminAuthProvider } from './context/AdminAuthContext';
import ScrollToTopFab from './components/Common/ScrollToTopFab';

function AppContent() {
  React.useEffect(() => {
    const handleContextMenu = (e) => {
      // Check if target is an image and NOT inside admin dashboard
      if (e.target.tagName === 'IMG' && !e.target.closest('.admin-dashboard')) {
        e.preventDefault();
      }
    };

    const handleDragStart = (e) => {
      // Check if target is an image and NOT inside admin dashboard
      if (e.target.tagName === 'IMG' && !e.target.closest('.admin-dashboard')) {
        e.preventDefault();
      }
    };

    document.addEventListener('contextmenu', handleContextMenu);
    document.addEventListener('dragstart', handleDragStart);

    return () => {
      document.removeEventListener('contextmenu', handleContextMenu);
      document.removeEventListener('dragstart', handleDragStart);
    };
  }, []);

  return (
    <div className="app-container">
      <main className="main-content">
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/admin" element={<AdminDashboard />} />
          <Route path="/quote" element={<CreateQuote />} />
          <Route path="/quote/:id" element={<SharedQuote />} />
          <Route path="/menu/:menuId" element={<SharedQuote isMenuMode={true} />} />
          <Route path="/package/:id" element={<SharedPackage />} />
          <Route path="/event/:slug" element={<SharedEvent />} />
          <Route path="/event/:slug/lotteria" element={<SharedLottery />} />
          <Route path="/login" element={<Login />} />
          <Route path="/recensioni" element={<ReviewsPage />} />
          <Route path="/lascia_una_recensione" element={<ReviewsPage />} />
          <Route path="/catalogo" element={<Catalog />} />
        </Routes>
      </main>
      <ScrollToTopFab />
    </div>
  );
}

function App() {
  return (
    <Router>
      <AdminAuthProvider>
        <InstallPromptProvider>
          <AppContent />
        </InstallPromptProvider>
      </AdminAuthProvider>
    </Router>
  );
}

export default App;
