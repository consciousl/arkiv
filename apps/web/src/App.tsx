import { AuthProvider } from './context/AuthContext';
import { UploadConfigProvider } from './context/UploadConfigContext';
import AppRoutes from './router';

export default function App() {
  return (
    <AuthProvider>
      <UploadConfigProvider>
        <AppRoutes />
      </UploadConfigProvider>
    </AuthProvider>
  );
}
