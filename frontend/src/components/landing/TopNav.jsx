import { Link } from 'react-router-dom'
import Wordmark from '../Wordmark'
import { useAuth } from '../../auth'

export default function TopNav() {
  const { enabled, session } = useAuth()
  return (
    <header className="topnav">
      <div className="wrap">
        <Wordmark to="/" onClick={() => window.scrollTo(0, 0)} />
        <nav aria-label="Main">
          <a href="#how">How it works</a>
          <a href="#feedback">Feedback</a>
          {enabled && !session && <Link className="nav-signin" to="/login">Sign in</Link>}
          <Link className="btn primary" to="/practice">Start practicing</Link>
        </nav>
      </div>
    </header>
  )
}
