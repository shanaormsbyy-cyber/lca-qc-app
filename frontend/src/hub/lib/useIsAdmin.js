import { useAuth } from '../../context/AuthContext';

// Admins can change training setup (rooms & skills, Foundations, caddy, resources, systems);
// managers can use it but not change it. The server enforces the same rule.
export default function useIsAdmin() {
  return useAuth().isAdmin;
}
