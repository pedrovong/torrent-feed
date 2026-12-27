import { useEffect } from 'react';
import { Detail } from './screens/Detail';
import { Feed } from './screens/Feed';
import { Search } from './screens/Search';
import { Picks } from './screens/Picks';
import { Settings } from './screens/Settings';
import { Sources } from './screens/Sources';
import { SignIn } from './screens/SignIn';
import { useAuth } from './auth';
import { Nav } from './components/Menu';
import { useWide } from './lib';
import { useRoute } from './nav';

export function App() {
  const { screen, itemId } = useRoute();
  const auth = useAuth();
  const wide = useWide();

  // Lift toasts above the floating bar at the bottom: the detail screen's, or the phone's tabs.
  useEffect(() => {
    document.documentElement.style.setProperty('--toast-lift', itemId ? '76px' : wide ? '0px' : '64px');
  }, [itemId, wide]);

  if (auth.state === 'loading') return null;
  if (auth.state !== 'in') return <SignIn hasPasskeys={auth.hasPasskeys} offerPasskey={auth.state === 'offer'} />;

  return (
    <>
      {screen === 'feed' && <Feed />}
      {screen === 'search' && <Search />}
      {screen === 'sources' && <Sources />}
      {screen === 'picks' && <Picks />}
      {screen === 'settings' && <Settings />}
      <Nav current={screen} />
      {itemId !== null && <Detail key={itemId} id={itemId} screen={screen} />}
    </>
  );
}
