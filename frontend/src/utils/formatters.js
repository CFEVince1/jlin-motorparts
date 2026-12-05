// Shared formatting helpers for consistent enterprise representation

export const formatCurrency = (amount) => {
    const numeric = typeof amount === 'number' ? amount : Number(amount) || 0;
    const sign = numeric < 0 ? '-' : '';
    return `${sign}₱${Math.abs(numeric).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    })}`;
};

export const formatShortDate = (raw) => {
    if (!raw) return '-';
    const str = String(raw).trim();
    const dateOnlyMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnlyMatch) {
        const [, year, month, day] = dateOnlyMatch;
        const localDate = new Date(Number(year), Number(month) - 1, Number(day));
        return localDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    }
    const parsed = new Date(str);
    if (Number.isNaN(parsed.getTime())) return str;
    return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};

export const formatRoleLabel = (role) => {
    const normalized = String(role || '').trim().toLowerCase();
    if (normalized === 'admin' || normalized === 'owner') return 'Admin';
    return 'Cashier / Staff';
};

export const formatShortOrderNo = (raw) => {
    if (!raw) return '-';
    let str = String(raw).trim();
    str = str.replace(/^SO-\d{4}-/i, 'SO-');
    str = str.replace(/^PO-\d{4}-/i, 'PO-');
    str = str.replace(/^SO-GC-0*(\d+)/i, (_, p1) => `SO-GC${p1.padStart(2, '0')}`);
    str = str.replace(/^SO-BAL-0*(\d+)/i, (_, p1) => `SO-BAL${p1.padStart(2, '0')}`);
    str = str.replace(/^PO-COD-0*(\d+)/i, (_, p1) => `PO-COD${p1.padStart(2, '0')}`);
    return str;
};

export const formatAuditDate = (dateString) => {
    if (!dateString) return '-';
    const date = new Date(dateString);
    if (isNaN(date.getTime())) return String(dateString);

    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const month = months[date.getMonth()];
    const day = String(date.getDate()).padStart(2, '0');
    const year = date.getFullYear();

    let hours = date.getHours();
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const ampm = hours >= 12 ? 'pm' : 'am';
    hours = hours % 12;
    hours = hours ? hours : 12;
    const formattedHours = String(hours).padStart(2, '0');

    return `${month} ${day}, ${year} • ${formattedHours}:${minutes} ${ampm}`;
};

/**
 * Format raw string into standard 13-digit GCash Reference Number pattern:
 * e.g. "8047 181 819162" (4 digits, space, 3 digits, space, 6 digits)
 */
export const formatGcashReference = (val) => {
    if (!val) return '';
    const digits = String(val).replace(/\D/g, '').slice(0, 13);
    if (digits.length <= 4) return digits;
    if (digits.length <= 7) return `${digits.slice(0, 4)} ${digits.slice(4)}`;
    return `${digits.slice(0, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
};

/**
 * Validates whether string contains exactly 13 digits for GCash Reference
 */
export const isValidGcashReference = (val) => {
    if (!val) return false;
    const digits = String(val).replace(/\D/g, '');
    return digits.length === 13;
};

/**
 * Only permits safe http:// or https:// external URLs for anchor href rendering.
 */
export const safeExternalUrl = (raw) => {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    try {
        const parsed = new URL(trimmed);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.href : null;
    } catch {
        return null;
    }
};
