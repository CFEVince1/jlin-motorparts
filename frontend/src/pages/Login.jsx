import { useState, useContext, useEffect } from 'react';
import { useNavigate, useLocation, Link } from 'react-router-dom';
import { AuthContext } from '../context/AuthContextValue';
import { LogIn, Eye, EyeOff } from 'lucide-react';
import toast from 'react-hot-toast';

import { z } from 'zod';

const loginSchema = z.object({
    username: z.string().min(1, 'Username is required'),
    password: z.string().min(1, 'Password is required')
});

const Login = () => {
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [errorMessage, setErrorMessage] = useState('');
    const [infoMessage, setInfoMessage] = useState('');
    const [loading, setLoading] = useState(false);
    const { login } = useContext(AuthContext);
    const navigate = useNavigate();
    const location = useLocation();

    useEffect(() => {
        if (location.state?.message) {
            setInfoMessage(location.state.message);
        }
        const kickedMsg = sessionStorage.getItem('loginMessage');
        if (kickedMsg) {
            setErrorMessage(kickedMsg);
            sessionStorage.removeItem('loginMessage');
        }
    }, [location.state]);

    const handleLogin = async (e) => {
        e.preventDefault();
        setErrorMessage('');
        try {
            // Validate data
            loginSchema.parse({ username, password });

            setLoading(true);
            const loginRes = await login(username, password);
            toast.success('Successfully logged in');
            const role = (loginRes?.user?.role || '').toLowerCase();
            if (role === 'admin') {
                navigate('/dashboard');
            } else {
                navigate('/pos');
            }
        } catch (err) {
            setLoading(false);
            const issues = err.issues || err.errors;
            if (issues && Array.isArray(issues)) {
                setErrorMessage(issues[0]?.message || 'Please fill in all fields');
                return;
            }
            const msg = err.response?.data?.message || err.response?.data?.error || 'Invalid credentials';
            setErrorMessage(msg);
        }
    };

    return (
        <main style={{
            display: 'flex',
            minHeight: '100vh',
            width: '100%',
            alignItems: 'center',
            justifyContent: 'center',
            position: 'relative',
            overflow: 'hidden',
            backgroundColor: 'var(--bg-dark)'
        }}>
            {/* High-priority hero backdrop for clean decode without CSS background delay */}
            <img
                src="/custom_login_bg.png"
                alt=""
                width={1024}
                height={571}
                fetchPriority="high"
                style={{
                    position: 'absolute',
                    inset: 0,
                    width: '100%',
                    height: '100%',
                    objectFit: 'cover',
                    zIndex: 0
                }}
            />

            {/* Radial scrim behind center panel */}
            <div style={{
                position: 'absolute',
                inset: 0,
                background: 'radial-gradient(ellipse at center, rgba(0,0,0,0.35) 0%, rgba(0,0,0,0.8) 100%)',
                pointerEvents: 'none',
                zIndex: 1
            }} />

            {/* Center Login Panel */}
            <div style={{
                zIndex: 2,
                width: '100%',
                maxWidth: '420px',
                padding: '20px',
                textAlign: 'center'
            }}>
                <div className="glass-panel" style={{
                    padding: '32px 28px',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: '12px',
                    boxShadow: '0 16px 36px rgba(0, 0, 0, 0.38)'
                }}>
                    <img
                        src="/jlin-logo.png"
                        alt="JLIN Motorparts Logo"
                        width={96}
                        height={96}
                        style={{
                            width: '96px',
                            height: '96px',
                            objectFit: 'contain',
                            borderRadius: '50%',
                            border: '2px solid var(--primary)',
                            backgroundColor: '#000000',
                            margin: '0 auto 14px auto',
                            display: 'block'
                        }}
                    />
                    <h1 className="login-title" style={{ color: 'var(--primary)', fontWeight: 700, textAlign: 'center' }}>
                        JLIN Motorparts
                    </h1>
                    <p style={{ color: 'var(--text-muted)', marginBottom: '22px', fontSize: '0.9rem' }}>Inventory &amp; Sales Tracking</p>

                    {infoMessage && (
                        <div role="status" style={{
                            padding: '10px 14px',
                            borderRadius: '8px',
                            backgroundColor: 'rgba(16, 185, 129, 0.12)',
                            border: '1px solid rgba(16, 185, 129, 0.4)',
                            color: 'var(--primary)',
                            fontSize: '0.85rem',
                            fontWeight: 500,
                            textAlign: 'left',
                            marginBottom: '16px'
                        }}>
                            <span>{infoMessage}</span>
                        </div>
                    )}

                    <form onSubmit={handleLogin} style={{ display: 'flex', flexDirection: 'column', gap: '14px', textAlign: 'left' }}>
                        <div>
                            <label htmlFor="login-username" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-main)', marginBottom: '6px' }}>
                                Username
                            </label>
                            <input
                                id="login-username"
                                type="text"
                                autoComplete="username"
                                placeholder="Enter username"
                                className="input-premium"
                                value={username}
                                onChange={(e) => {
                                    setUsername(e.target.value);
                                    if (errorMessage) setErrorMessage('');
                                }}
                                required
                            />
                        </div>
                        <div>
                            <label htmlFor="login-password" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-main)', marginBottom: '6px' }}>
                                Password
                            </label>
                            <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                                <input
                                    id="login-password"
                                    type={showPassword ? "text" : "password"}
                                    autoComplete="current-password"
                                    placeholder="Enter password"
                                    className="input-premium"
                                    style={{ 
                                        width: '100%', 
                                        paddingRight: '46px',
                                        borderColor: errorMessage ? 'var(--danger)' : undefined 
                                    }}
                                    value={password}
                                    onChange={(e) => {
                                        setPassword(e.target.value);
                                        if (errorMessage) setErrorMessage('');
                                    }}
                                    required
                                />
                                <button 
                                    type="button" 
                                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                                    onClick={() => setShowPassword(!showPassword)}
                                    style={{ 
                                        position: 'absolute', 
                                        right: '2px',
                                        width: '44px',
                                        height: '44px',
                                        background: 'none', 
                                        border: 'none', 
                                        color: 'var(--text-muted)', 
                                        cursor: 'pointer',
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        padding: '0'
                                    }}
                                >
                                    {showPassword ? <EyeOff size={20} aria-hidden="true" /> : <Eye size={20} aria-hidden="true" />}
                                </button>
                            </div>
                        </div>

                        <div style={{ textAlign: 'right', marginTop: '-4px' }}>
                            <Link 
                                to="/forgot-password" 
                                style={{ 
                                    color: 'var(--text-muted)', 
                                    fontSize: '0.85rem', 
                                    textDecoration: 'none',
                                    transition: 'color 0.2s',
                                    display: 'inline-block',
                                    padding: '4px 0'
                                }}
                                onMouseEnter={(e) => e.target.style.color = 'var(--primary)'}
                                onMouseLeave={(e) => e.target.style.color = 'var(--text-muted)'}
                            >
                                Forgot password?
                            </Link>
                        </div>

                        {errorMessage && (
                            <div role="alert" style={{
                                padding: '10px 14px',
                                borderRadius: '8px',
                                backgroundColor: 'rgba(239, 68, 68, 0.12)',
                                border: '1px solid rgba(239, 68, 68, 0.4)',
                                color: 'var(--danger)',
                                fontSize: '0.85rem',
                                fontWeight: 500,
                                textAlign: 'left',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '8px'
                            }}>
                                <span>{errorMessage}</span>
                            </div>
                        )}

                        <button 
                            type="submit" 
                            className="btn-primary" 
                            style={{ marginTop: '4px', width: '100%' }}
                            disabled={loading}
                        >
                            <LogIn size={18} aria-hidden="true" /> {loading ? 'Logging in...' : 'Login'}
                        </button>
                    </form>
                </div>
            </div>
        </main>
    );
};

export default Login;
