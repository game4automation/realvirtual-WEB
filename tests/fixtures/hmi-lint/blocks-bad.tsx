import { InfoOutlined as Info, HelpOutline } from '@mui/icons-material';
import Help from '@mui/icons-material/HelpOutline';

// Three local EmptyState definitions, each in its own scope so the fixture stays valid TypeScript.
export function emptyFunction() { function EmptyState() { return null; } return EmptyState; }
export function emptyArrow() { const EmptyState = () => null; return EmptyState; }
export function emptyClass() { class EmptyState {} return EmptyState; }
export const icons = [Info, HelpOutline, Help];
