import React, { useState, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import ProductManager from '../components/Admin/ProductManager';
import PackageBuilder from '../components/Admin/PackageBuilder';
import SettingsManager from '../components/Admin/SettingsManager';
import QuoteManager from '../components/Admin/QuoteManager';
import ReviewManager from '../components/Admin/ReviewManager';
import EventManager from '../components/Admin/EventManager';
import AgentKeysManager from '../components/Admin/AgentKeysManager';
import BachecaManager from '../components/Admin/BachecaManager';
import SecurityManager from '../components/Admin/SecurityManager';
import { useAdminAuth } from '../context/AdminAuthContext';
import { 
    Menu, 
    X, 
    FileText, 
    Package, 
    Layers, 
    Calendar, 
    Star, 
    Settings, 
    KeyRound,
    MessageSquare,
    ShieldCheck,
    Home, 
    LogOut,
    ChevronRight
} from 'lucide-react';

const TABS = [
    { id: 'quotes', label: 'Preventivi', icon: FileText, description: 'Gestione e creazione preventivi clienti' },
    { id: 'products', label: 'Prodotti', icon: Package, description: 'Catalogo prodotti, prezzi e visibilità' },
    { id: 'packages', label: 'Pacchetti', icon: Layers, description: 'Menu fissi e pacchetti catering' },
    { id: 'events', label: 'Eventi', icon: Calendar, description: 'Gestione eventi speciali e buffet' },
    { id: 'reviews', label: 'Recensioni', icon: Star, description: 'Approvazione e gestione recensioni clienti' },
    { id: 'settings', label: 'Impostazioni', icon: Settings, description: 'Configurazione generale del sito' },
    { id: 'api', label: 'API', icon: KeyRound, description: 'Chiavi API e permessi per agenti esterni' },
    { id: 'bacheca', label: 'Bacheca', icon: MessageSquare, description: 'Partecipanti, chiavi e audit bacheca tra Muse' },
    { id: 'security', label: 'Sicurezza', icon: ShieldCheck, description: 'Passkey, amministratori, sessioni e audit accessi' },
];

const AdminDashboard = () => {
    const location = useLocation();
    const navigate = useNavigate();
    const queryParams = new URLSearchParams(location.search);
    const [activeTab, setActiveTab] = useState(queryParams.get('tab') || 'quotes');
    const [autoOpenQuoteModal, setAutoOpenQuoteModal] = useState(false);
    const [isSidebarOpen, setIsSidebarOpen] = useState(false);
    const [isLogoutModalOpen, setIsLogoutModalOpen] = useState(false);
    const [isLoggingOut, setIsLoggingOut] = useState(false);
    const searchId = queryParams.get('searchId') || '';
    const { loading: authLoading, isFullAdmin, logout } = useAdminAuth();

    useEffect(() => {
        if (!authLoading && !isFullAdmin) {
            const currentPath = `${location.pathname}${location.search}`;
            navigate(`/login?redirect=${encodeURIComponent(currentPath)}`, { replace: true });
        }
    }, [authLoading, isFullAdmin, location.pathname, location.search, navigate]);

    // Update active tab if URL query changes
    useEffect(() => {
        const tabFromUrl = queryParams.get('tab');
        if (tabFromUrl && tabFromUrl !== activeTab) {
            setActiveTab(tabFromUrl);
        }
    }, [location.search]);

    // Modal / Sidebar scroll lock
    useEffect(() => {
        if (isSidebarOpen || isLogoutModalOpen) {
            document.body.classList.add('modal-open');
        } else {
            document.body.classList.remove('modal-open');
        }
        return () => document.body.classList.remove('modal-open');
    }, [isSidebarOpen, isLogoutModalOpen]);

    // Close on escape
    useEffect(() => {
        const handleKeyDown = (e) => {
            if (e.key === 'Escape') {
                if (isLogoutModalOpen) {
                    setIsLogoutModalOpen(false);
                } else if (isSidebarOpen) {
                    setIsSidebarOpen(false);
                }
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isSidebarOpen, isLogoutModalOpen]);

    const handleTabSelect = (tabId) => {
        setActiveTab(tabId);
        navigate(`/admin?tab=${tabId}`, { replace: true });
        setIsSidebarOpen(false);
    };

    const currentTabObj = TABS.find(t => t.id === activeTab) || TABS[0];

    if (authLoading || !isFullAdmin) {
        return (
            <div className="container" style={{ textAlign: 'center', padding: '5rem 1rem', color: 'var(--color-text-muted)' }}>
                Verifica autenticazione amministratore in corso...
            </div>
        );
    }

    return (
        <div className="container admin-dashboard" style={{ position: 'relative', minHeight: '100vh', paddingBottom: '3rem' }}>
            
            {/* Top Navigation Bar with Sidebar Trigger on the right */}
            <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0.85rem 0',
                marginBottom: '1.75rem',
                borderBottom: '1px solid var(--color-border)',
                flexWrap: 'wrap',
                gap: '1rem'
            }}>
                {/* Left: Current section label */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <span style={{ fontSize: '1.35rem', fontWeight: '800', color: 'var(--color-primary-dark)', letterSpacing: '-0.3px' }}>
                        {currentTabObj.label}
                    </span>
                    <span style={{ fontSize: '0.82rem', color: 'var(--color-text-muted)', backgroundColor: 'rgba(0,0,0,0.04)', padding: '2px 8px', borderRadius: '6px' }}>
                        Pannello Admin
                    </span>
                </div>

                {/* Right: Button to open sidebar */}
                <button
                    type="button"
                    onClick={() => setIsSidebarOpen(true)}
                    className="btn btn-outline"
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.6rem',
                        padding: '0.6rem 1.1rem',
                        borderRadius: '12px',
                        fontWeight: '700',
                        backgroundColor: 'white',
                        boxShadow: 'var(--shadow-sm)',
                        border: '1.5px solid var(--color-border)'
                    }}
                    title="Apri menu sezioni"
                >
                    <Menu size={20} style={{ color: 'var(--color-primary)' }} />
                    <span>Menu</span>
                </button>
            </div>

            {/* Sidebar Drawer and Backdrop */}
            <div
                className="admin-sidebar-backdrop"
                onClick={() => setIsSidebarOpen(false)}
                style={{
                    position: 'fixed',
                    top: 0,
                    left: 0,
                    right: 0,
                    bottom: 0,
                    backgroundColor: 'rgba(0, 0, 0, 0.55)',
                    backdropFilter: 'blur(4px)',
                    zIndex: 5000,
                    opacity: isSidebarOpen ? 1 : 0,
                    pointerEvents: isSidebarOpen ? 'auto' : 'none',
                    transition: 'opacity 0.25s ease'
                }}
            >
                <aside
                    className="admin-sidebar-drawer"
                    onClick={(e) => e.stopPropagation()}
                    style={{
                        position: 'fixed',
                        top: 0,
                        right: 0,
                        bottom: 0,
                        width: '320px',
                        maxWidth: '85vw',
                        backgroundColor: '#1E1214',
                        color: 'white',
                        boxShadow: '-6px 0 30px rgba(0, 0, 0, 0.5)',
                        display: 'flex',
                        flexDirection: 'column',
                        transform: isSidebarOpen ? 'translateX(0)' : 'translateX(100%)',
                        transition: 'transform 0.28s cubic-bezier(0.4, 0, 0.2, 1)',
                        zIndex: 5001,
                        overflowY: 'auto'
                    }}
                >
                    {/* Sidebar Header */}
                    <div style={{
                        padding: '1.5rem',
                        borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        backgroundColor: 'rgba(0, 0, 0, 0.2)'
                    }}>
                        <div>
                            <h3 style={{ margin: 0, fontSize: '1.3rem', color: 'white', fontWeight: '800', letterSpacing: '-0.3px' }}>
                                Muse Catering
                            </h3>
                            <span style={{ fontSize: '0.78rem', color: 'var(--color-accent-light)', textTransform: 'uppercase', letterSpacing: '1px', fontWeight: '600' }}>
                                Menu Amministrazione
                            </span>
                        </div>
                        <button
                            type="button"
                            onClick={() => setIsSidebarOpen(false)}
                            style={{
                                background: 'rgba(255, 255, 255, 0.1)',
                                border: 'none',
                                color: 'white',
                                width: '36px',
                                height: '36px',
                                borderRadius: '10px',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                cursor: 'pointer',
                                transition: 'background 0.2s ease'
                            }}
                            title="Chiudi menu"
                        >
                            <X size={20} />
                        </button>
                    </div>

                    {/* Navigation Items */}
                    <nav style={{ flex: 1, padding: '1.25rem 0.75rem', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                        {TABS.map((tab) => {
                            const Icon = tab.icon;
                            const isSelected = activeTab === tab.id;
                            return (
                                <button
                                    key={tab.id}
                                    type="button"
                                    onClick={() => handleTabSelect(tab.id)}
                                    style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        padding: '0.9rem 1.1rem',
                                        borderRadius: '14px',
                                        border: 'none',
                                        backgroundColor: isSelected ? 'var(--color-primary)' : 'transparent',
                                        color: isSelected ? 'white' : 'rgba(255, 255, 255, 0.8)',
                                        fontWeight: isSelected ? '700' : '500',
                                        fontSize: '1rem',
                                        cursor: 'pointer',
                                        textAlign: 'left',
                                        transition: 'all 0.18s ease',
                                        boxShadow: isSelected ? '0 4px 16px rgba(155, 57, 61, 0.45)' : 'none'
                                    }}
                                >
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.9rem' }}>
                                        <div style={{
                                            width: '32px',
                                            height: '32px',
                                            borderRadius: '8px',
                                            backgroundColor: isSelected ? 'rgba(255, 255, 255, 0.18)' : 'rgba(255, 255, 255, 0.05)',
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'center'
                                        }}>
                                            <Icon size={18} style={{ color: isSelected ? 'white' : 'var(--color-accent-light)' }} />
                                        </div>
                                        <div>
                                            <div style={{ lineHeight: '1.2' }}>{tab.label}</div>
                                            <div style={{ fontSize: '0.72rem', color: isSelected ? 'rgba(255, 255, 255, 0.8)' : 'rgba(255, 255, 255, 0.45)', marginTop: '2px' }}>
                                                {tab.description}
                                            </div>
                                        </div>
                                    </div>
                                    <ChevronRight size={16} style={{ opacity: isSelected ? 1 : 0.4 }} />
                                </button>
                            );
                        })}
                    </nav>

                    {/* Sidebar Footer */}
                    <div style={{
                        padding: '1.25rem',
                        borderTop: '1px solid rgba(255, 255, 255, 0.08)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '0.75rem',
                        backgroundColor: 'rgba(0, 0, 0, 0.2)'
                    }}>
                        <a
                            href="/"
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '0.75rem',
                                padding: '0.75rem 1rem',
                                borderRadius: '10px',
                                color: 'rgba(255, 255, 255, 0.85)',
                                textDecoration: 'none',
                                fontSize: '0.92rem',
                                backgroundColor: 'rgba(255, 255, 255, 0.06)'
                            }}
                        >
                            <Home size={18} style={{ color: 'var(--color-accent-light)' }} />
                            <span>Vai al sito pubblico</span>
                        </a>
                        <button
                            type="button"
                            onClick={() => setIsLogoutModalOpen(true)}
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '0.75rem',
                                padding: '0.75rem 1rem',
                                borderRadius: '10px',
                                border: '1px solid rgba(220, 38, 38, 0.35)',
                                backgroundColor: 'rgba(220, 38, 38, 0.1)',
                                color: '#fca5a5',
                                fontSize: '0.92rem',
                                cursor: 'pointer',
                                textAlign: 'left',
                                transition: 'all 0.2s ease'
                            }}
                        >
                            <LogOut size={18} />
                            <span>Disconnetti</span>
                        </button>
                    </div>
                </aside>
            </div>

            {/* Active Content View */}
            {activeTab === 'quotes' && (
                <QuoteManager 
                    initialSearchId={searchId} 
                    autoOpenNewModal={autoOpenQuoteModal} 
                    onModalOpened={() => setAutoOpenQuoteModal(false)} 
                />
            )}
            {activeTab === 'products' && <ProductManager />}
            {activeTab === 'packages' && <PackageBuilder />}
            {activeTab === 'events' && <EventManager />}
            {activeTab === 'reviews' && <ReviewManager />}
            {activeTab === 'settings' && <SettingsManager />}
            {activeTab === 'api' && <AgentKeysManager />}
            {activeTab === 'bacheca' && <BachecaManager />}
            {activeTab === 'security' && <SecurityManager />}

            {/* Modale di Conferma Logout */}
            {isLogoutModalOpen && (
                <div
                    className="modal-overlay"
                    onClick={() => setIsLogoutModalOpen(false)}
                    style={{
                        position: 'fixed',
                        top: 0,
                        left: 0,
                        right: 0,
                        bottom: 0,
                        backgroundColor: 'rgba(0,0,0,0.6)',
                        backdropFilter: 'blur(4px)',
                        display: 'flex',
                        justifyContent: 'center',
                        alignItems: 'center',
                        zIndex: 6000,
                        padding: '1rem'
                    }}
                >
                    <div
                        className="modal-content bounce-in"
                        onClick={e => e.stopPropagation()}
                        style={{
                            backgroundColor: 'white',
                            borderRadius: '20px',
                            width: '100%',
                            maxWidth: '440px',
                            padding: '1.75rem',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '1.25rem',
                            boxShadow: 'var(--shadow-xl)',
                            border: '1px solid rgba(0,0,0,0.08)'
                        }}
                    >
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '1rem' }}>
                            <div style={{
                                width: '46px',
                                height: '46px',
                                borderRadius: '12px',
                                backgroundColor: 'rgba(220, 38, 38, 0.12)',
                                color: '#dc2626',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0
                            }}>
                                <LogOut size={22} />
                            </div>
                            <div style={{ flex: 1 }}>
                                <h3 style={{ margin: '0 0 0.35rem 0', fontSize: '1.2rem', color: 'var(--color-primary-dark)', fontWeight: 'bold' }}>
                                    Conferma Logout
                                </h3>
                                <p style={{ margin: 0, fontSize: '0.9rem', color: 'var(--color-text-muted)', lineHeight: '1.5' }}>
                                    Sei sicuro di voler effettuare la disconnessione dal pannello di amministrazione?
                                </p>
                            </div>
                            <button
                                onClick={() => setIsLogoutModalOpen(false)}
                                style={{
                                    background: 'none',
                                    border: 'none',
                                    cursor: 'pointer',
                                    color: 'var(--color-text-muted)',
                                    padding: '4px',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    borderRadius: '50%'
                                }}
                            >
                                <X size={20} />
                            </button>
                        </div>

                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', marginTop: '0.5rem' }}>
                            <button
                                type="button"
                                className="btn btn-outline"
                                onClick={() => setIsLogoutModalOpen(false)}
                                style={{ padding: '0.65rem 1.25rem', fontSize: '0.9rem' }}
                            >
                                Annulla
                            </button>
                            <button
                                type="button"
                                className="btn btn-primary"
                                disabled={isLoggingOut}
                                onClick={async () => {
                                    setIsLoggingOut(true);
                                    try {
                                        await logout();
                                    } finally {
                                        navigate('/login', { replace: true });
                                    }
                                }}
                                style={{
                                    padding: '0.65rem 1.25rem',
                                    fontSize: '0.9rem',
                                    backgroundColor: '#dc2626',
                                    borderColor: '#dc2626',
                                    color: 'white',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '0.5rem',
                                    boxShadow: '0 4px 12px rgba(220, 38, 38, 0.3)'
                                }}
                            >
                                <LogOut size={16} /> Disconnetti
                            </button>
                        </div>
                    </div>
                </div>
            )}

        </div>
    );
};

export default AdminDashboard;
