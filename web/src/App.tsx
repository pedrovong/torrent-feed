import { useEffect } from 'react';
import { Detail } from './screens/Detail';
import { Feed } from './screens/Feed';
import { Search } from './screens/Search';
import { Picks } from './screens/Picks';
import { Settings } from './screens/Settings';
import { Sources } from './screens/Sources';
import { SignIn } from './screens/SignIn';
import { useAuth } from './auth';
import { TopNav } from './components/Menu';
import { useRoute } from './nav';

export function App() {
  const { screen, itemId } = useRoute();
  const auth = useAuth();

  // Lift toasts above the detail screen's pinned action bar.
  useEffect(() => {
    document.documentElement.style.setProperty('--toast-lift', itemId ? '84px' : '0px');
  }, [itemId]);

  if (auth.state === 'loading') return null;
  if (auth.state !== 'in') return <SignIn hasPasskeys={auth.hasPasskeys} offerPasskey={auth.state === 'offer'} />;

  return (
    <>
      <TopNav current={screen} />
      {screen === 'feed' && <Feed />}
      {screen === 'search' && <Search />}
      {screen === 'sources' && <Sources />}
      {screen === 'picks' && <Picks />}
      {screen === 'settings' && <Settings />}
      {itemId !== null && <Detail key={itemId} id={itemId} screen={screen} />}
    </>
  );
}
