// Step 2 — bank connection via Plaid.
//
// "Connect with Plaid" drives the real Plaid Link flow: usePlaidLink +
// createPlaidVerificationSession + fetchRelinkLinkToken + exchangeRelink,
// reused as-is from src/hooks and src/api rather than re-implemented. The
// bank gate on /portal (PortalBankVerificationGate) sends customers here
// instead of running it in place.
//
// A customer Plaid will not connect can fall back to manual verification
// through MOOV — the same void check + account/routing details the main flow's
// bankInfo step collects. That submission is reviewed by a person first, and
// only then sent a verification deposit whose code the customer enters here
// (PORTAL-MOOV-04). Where it stands is read from the summary on every render
// (`openSubmission` over `bank_history`, plus `awaiting_codes`), so a reload
// shows the same stage instead of dropping back to "connect".
//
// Connecting a bank first needs a texted phone code while the server says so
// (`phone.required_for_bank`, ASTRA-18): the verify card stands above the
// connect card, whose buttons appear once the phone is verified. The server
// refuses the bank endpoints by itself (403 PHONE_VERIFICATION_REQUIRED); the
// card is the way through, and a refusal re-reads the summary.

import { useI18n } from '../../context/I18nContext'
import { useCallback, useEffect, useRef, useState } from 'react'
import MoovFallback from './MoovFallback'
import PhoneVerify, { PhoneVerified } from './PhoneVerify'
import BankHistory from './BankHistory'
import BankCodeEntry from './BankCodeEntry'
import { bankLabel, bankChangeUnderWay, historyNoteKey, openSubmission } from '../../components/bankDisplay'
import PlaidExchangeErrorPanel from '../../components/PlaidExchangeErrorPanel'
import usePlaidLink from '../../hooks/usePlaidLink'
import { createPlaidVerificationSession } from '../../api/portal'
import { fetchRelinkLinkToken, exchangeRelink } from '../../api/relink'

function BankIcon() {
  return (
    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 3l9 4.5H3L12 3zM4.5 10.5v6m5-6v6m5-6v6m5-6v6M3 20.25h18" />
    </svg>
  )
}

function ShieldIcon() {
  return (
    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751A11.959 11.959 0 0112 2.714z" />
    </svg>
  )
}

// `method` is the active history entry's: a bank verified through a MOOV
// submission must not say "Connected through Plaid".
function Connected({ bank, method, onRelink }) {
  const { t } = useI18n()
  const label = bankLabel(bank)
  const note = method && method !== 'plaid'
    ? historyNoteKey({ status: 'active', method })
    : 'attention.bank.verifiedNote'
  return (
    <div className="bg-white rounded-2xl border border-gray-200 shadow-ds-sm p-6">
      <div className="flex items-start gap-4">
        <span className="w-10 h-10 rounded-full bg-green-50 border border-green-200 text-green-600 flex items-center justify-center shrink-0">
          <ShieldIcon />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-gray-900">{t('attention.bank.verifiedTitle')}</p>
          {label && <p className="text-sm text-gray-500 mt-0.5">{label}</p>}
          <p className="text-xs text-gray-400 mt-2">{t(note)}</p>

          <p className="text-xs text-gray-500 mt-4 mb-2">{t('attention.bank.changeQ')}</p>
          <button
            type="button"
            onClick={onRelink}
            className="px-4 py-2 text-xs font-semibold text-gray-700 bg-white border border-gray-300
                       hover:bg-gray-50 rounded-lg transition-colors duration-ds-normal cursor-pointer
                       focus:outline-none focus:ring-2 focus:ring-gray-300"
          >
            {t('plaidStub.retryDifferentAccountBtn')}
          </button>
        </div>
      </div>
    </div>
  )
}

// A submitted bank waiting on us: `review` before our team approves it (nothing
// has gone to Moov yet), `deposit` once approved while the verification deposit
// is on its way.
function SubmissionWaiting({ stage, submission }) {
  const { t } = useI18n()
  const label = bankLabel(submission)
  const [title, body, note] = stage === 'deposit'
    ? ['attention.bank.depositTitle', 'attention.bank.depositBody', 'attention.bank.depositNote']
    : ['attention.bank.pendingTitle', 'attention.bank.pendingBody', 'attention.bank.pendingNote']

  return (
    <div className="bg-white rounded-2xl border border-gray-200 shadow-ds-sm p-6" data-stage={stage}>
      <div className="flex items-start gap-4">
        <span className="w-10 h-10 rounded-full bg-amber-50 border border-amber-200 text-amber-600 flex items-center justify-center shrink-0">
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
        </span>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-gray-900">{t(title)}</p>
          {label && <p className="text-sm text-gray-700 mt-0.5">{label}</p>}
          <p className="text-sm text-gray-500 mt-1 leading-relaxed">{t(body)}</p>
          <p className="text-xs text-gray-400 mt-2">{t(note)}</p>
        </div>
      </div>
    </div>
  )
}

// `connectRequested` / `onConnectRequestHandled`: the page's one-shot request to
// open Plaid as soon as this tab shows (the red reminder's "Connect now"). The
// page owns the flag because the click happens outside this tab; it is cleared
// through `onConnectRequestHandled` the moment it is read.
export default function Step2Bank({
  token, bank, history = [], awaitingCodes = [], connected, phone, onConnected, onManualSubmitted, onVerified,
  onPhoneVerified, onRefresh, connectRequested = false, onConnectRequestHandled,
}) {
  const { t } = useI18n()
  // `phone` is null while the feature is off: nothing is asked then.
  const phoneRequired = phone?.required_for_bank === true
  // A bank on file that is not linked through Plaid (typed in, imported, or a
  // Plaid link from before live items were kept) is named, so the card never
  // says "No account connected" above a history listing that same account as
  // in use. Only the copy changes — the gate is still `bankVerified`.
  const onFileLabel = connected ? null : bankLabel(bank)
  // The connect card's copy. Connected here means relinking — the bank in use
  // is named in the strip above, so the card must not say "No account connected".
  const connectCopy = connected ? 'relink' : onFileLabel ? 'onFile' : 'none'
  const submission = openSubmission(history)
  const submissionCode = awaitingCodes.find((c) => c.target === 'submission')
  // A code for the bank in use itself (PORTAL-MOOV-02), independent of any submission.
  const currentCodes = awaitingCodes.filter((c) => c.target !== 'submission')
  const [moovOpen, setMoovOpen] = useState(false)
  // Swapping banks: the connected account stays in place until a new one is
  // linked, so backing out leaves the customer exactly where they were.
  // A connected customer only reaches this tab through the overview's "Update
  // bank" (the gate and the reminder send unverified ones), so they start on the
  // connect card (ATTENTION-DIRECT-OPEN-01) — unless a change is already under
  // way or a code is awaited: those screens are what they came back for, and
  // the connect card hides them.
  const [relinking, setRelinking] = useState(
    () => connected && !bankChangeUnderWay(history) && awaitingCodes.length === 0,
  )
  // { code, details, message } — a rejected exchange, shown in full. The
  // connected account is never cleared on the way through.
  const [error, setError] = useState(null)

  // idle | connecting | verifying — the same states
  // PortalBankVerificationGate's "Verify" button drives.
  const [status, setStatus] = useState('idle')
  const busy = status === 'connecting' || status === 'verifying'

  // The minted re-link token is needed again at exchange time. Lives in a ref
  // rather than state because Plaid's onSuccess fires outside React's update
  // cycle and must not race a re-render.
  const relinkTokenRef = useRef(null)

  const fetchLinkToken = useCallback(async () => {
    const { ok, data } = await createPlaidVerificationSession(token)

    // The phone check lapsed since the page loaded: show the verify card again.
    if (data?.code === 'PHONE_VERIFICATION_REQUIRED') {
      onRefresh?.()
      return { ok: false, data: { code: data.code, message: t('attention.phone.gateExpired') } }
    }

    if (!ok || !data?.success || !data?.relink_token) {
      return { ok: false, data: { code: 'PORTAL_SESSION_UNAVAILABLE' } }
    }

    relinkTokenRef.current = data.relink_token
    return fetchRelinkLinkToken(data.relink_token)
  }, [token, onRefresh, t])

  const handleSuccess = useCallback(async (publicToken, metadata) => {
    setStatus('verifying')
    setError(null)

    const { ok, data } = await exchangeRelink(relinkTokenRef.current, {
      publicToken,
      accountId: metadata?.accounts?.[0]?.id,
      metadata,
    })

    setStatus('idle')

    if (ok && data?.success) {
      setRelinking(false)
      onConnected()
      return
    }

    // Identity rejections carry a code + details the shared panel renders with
    // actionable guidance ("pick a different account", "contact support").
    setError({ code: data?.code, details: data?.details, message: data?.message })
  }, [onConnected])

  const handleExit = useCallback((err) => {
    setStatus((prev) => (prev === 'verifying' ? prev : 'idle'))
    if (err) setError({ code: null, message: t('portal.bankGate.errorInterrupted') })
  }, [t])

  const handleLinkError = useCallback(({ code, message }) => {
    setStatus('idle')
    setError({
      code: null,
      message:
        code === 'PLAID_SCRIPT_MISSING'
          ? t('portal.bankGate.errorScript')
          : message || t('portal.bankGate.errorSession'),
    })
  }, [t])

  const { open } = usePlaidLink({
    fetchLinkToken,
    onSuccess: handleSuccess,
    onExit: handleExit,
    onError: handleLinkError,
  })

  const connect = async () => {
    if (busy) return
    setError(null)
    setStatus('connecting')

    const opened = await open()
    // `open` reports its own failure through onError, which resets the status.
    if (!opened) setStatus('idle')
  }

  // The reminder's "Connect now" (ATTENTION-REMINDER-CONNECT-01) means connect,
  // not "take me to a page with another Connect button" — customers pressed it,
  // landed here and stopped. So the request opens Plaid itself, and a failure
  // lands in the error panel above the still-usable button like any other.
  //
  // Not while a verification code is awaited (PORTAL-MOOV-02): entering it is
  // what that customer came back for, and a new link would replace the bank it
  // verifies. Nor while the phone check is due (ASTRA-22): the server would
  // refuse the link session, and the verify card is what the tab shows then.
  // `requestHandledRef` keeps StrictMode's doubled mount effect from
  // minting two link sessions for one click; it re-arms when the flag clears.
  const requestHandledRef = useRef(false)
  useEffect(() => {
    if (!connectRequested) {
      requestHandledRef.current = false
      return
    }
    if (requestHandledRef.current) return
    requestHandledRef.current = true

    onConnectRequestHandled?.()
    if (awaitingCodes.length === 0 && !phoneRequired) connect()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reacts to the request, not to every new `connect`
  }, [connectRequested])

  return (
    <div className="space-y-4">
      <header className="mb-2">
        <h2 className="text-xl font-bold text-gray-900">{t('attention.bank.heading')}</h2>
        <p className="text-sm text-gray-500 mt-1 max-w-2xl">{t('attention.bank.blurb')}</p>
      </header>

      {error && (error.code ? (
        <PlaidExchangeErrorPanel code={error.code} details={error.details} message={error.message} />
      ) : (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3.5 mb-4" role="alert">
          <p className="text-sm font-semibold text-red-800" role="alert">{error.message}</p>
        </div>
      ))}

      {/* The account in force stays on screen for the whole swap, so it is
          never in doubt that nothing has been given up yet. */}
      {connected && relinking && (
        <div className="flex items-center gap-3 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 mb-4">
          <span className="w-2 h-2 rounded-full bg-green-500 shrink-0" aria-hidden="true" />
          <p className="text-xs text-gray-600 min-w-0">
            <span className="font-semibold text-gray-800">{t('attention.bank.stillConnected')}</span>{' '}
            {bankLabel(bank)}
          </p>
        </div>
      )}

      {!relinking && currentCodes.map((entry) => (
        <BankCodeEntry
          key={entry.target}
          token={token}
          entry={entry}
          bankName={bankLabel(bank)}
          onVerified={onVerified}
          onStale={onRefresh}
        />
      ))}

      {/* The phone check guards the connect card's buttons, so it stands above
          that card and only where the card is shown. */}
      {phone && !(connected && !relinking) && !(submission && !relinking) && (phoneRequired ? (
        <PhoneVerify
          token={token}
          onFile={phone.on_file}
          verifiedMasked={phone.verified_at ? phone.masked : null}
          onVerified={(fresh) => {
            // The gate's refusal that brought the card back is answered now.
            setError(null)
            onPhoneVerified(fresh)
          }}
        />
      ) : (
        phone.masked && <PhoneVerified masked={phone.masked} />
      ))}

      {connected && !relinking ? (
        <Connected
          bank={bank}
          method={history.find((e) => e.status === 'active')?.method}
          onRelink={() => { setError(null); setRelinking(true) }}
        />
      ) : submission && !relinking ? null : (
        <div className="bg-white rounded-2xl border border-gray-200 shadow-ds-sm p-6 sm:p-8">
          <div className="flex items-start gap-4 max-w-2xl">
            <span className="w-10 h-10 rounded-full bg-blue-50 border border-blue-200 text-primary flex items-center justify-center shrink-0">
              <BankIcon />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-gray-900">
                {t(`attention.bank.${connectCopy}Title`)}
              </p>
              {onFileLabel && <p className="text-sm text-gray-700 mt-0.5">{onFileLabel}</p>}
              <p className="text-sm text-gray-500 mt-1 leading-relaxed">
                {t(`attention.bank.${connectCopy}Body`)}
              </p>

              <ul className="mt-4 space-y-2">
                {['b1', 'b2', 'b3'].map((k) => (
                  <li key={k} className="flex items-start gap-2 text-xs text-gray-500">
                    <span className="text-green-600 mt-0.5 shrink-0"><ShieldIcon /></span>
                    {t(`attention.bank.${k}`)}
                  </li>
                ))}
              </ul>

              {phoneRequired ? (
                <p className="text-xs text-gray-500 mt-6" data-role="phone-first">{t('attention.phone.connectAfter')}</p>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={connect}
                    disabled={busy}
                    className="mt-6 px-5 py-2.5 text-sm font-semibold text-white bg-primary hover:bg-secondary rounded-lg
                               shadow-ds-sm transition-colors duration-ds-normal cursor-pointer
                               focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-60"
                  >
                    {busy
                      ? (status === 'verifying' ? t('portal.bankGate.verifying') : t('attention.bank.opening'))
                      : t('attention.bank.connect')}
                  </button>
                  {/* Deliberately quiet: Plaid is the path we want people on, so the
                      fallback is smaller and carries no accent colour. The underline
                      keeps it discoverable as a control without competing for the eye. */}
                  <p className="text-xs text-gray-500 mt-4 leading-relaxed">
                    {t('attention.moov.q')}{' '}
                    <button
                      type="button"
                      onClick={() => setMoovOpen(true)}
                      className="font-medium text-gray-600 hover:text-gray-900 underline underline-offset-2
                                 transition-colors duration-ds-normal focus:outline-none focus:ring-2
                                 focus:ring-gray-300 rounded"
                    >
                      {t('attention.moov.link')}
                    </button>
                    .
                  </p>
                </>
              )}

              {relinking && (
                <button
                  type="button"
                  onClick={() => { setRelinking(false); setError(null) }}
                  className="mt-4 px-4 py-2 text-xs font-medium text-gray-600 bg-white border border-gray-200
                             hover:bg-gray-50 rounded-lg transition-colors duration-ds-normal"
                >
                  {t('attention.bank.keepBtn')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* A submitted bank follows the bank in use — beside the Plaid card when
          one is connected, in place of the connect card when not. */}
      {submission && !relinking && (submissionCode ? (
        <BankCodeEntry
          token={token}
          entry={submissionCode}
          bankName={bankLabel(submission)}
          onVerified={onVerified}
          onStale={onRefresh}
        />
      ) : (
        <SubmissionWaiting
          stage={submission.status === 'pending_verification' ? 'deposit' : 'review'}
          submission={submission}
        />
      ))}

      {/* Shown in every state: what is in force, what was, and what is waiting. */}
      <BankHistory entries={history} />

      <MoovFallback
        open={moovOpen}
        token={token}
        onClose={() => setMoovOpen(false)}
        onSubmitted={() => { setMoovOpen(false); onManualSubmitted() }}
        onPhoneRequired={onRefresh}
      />
    </div>
  )
}
