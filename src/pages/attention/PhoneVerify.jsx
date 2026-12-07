// Step 2's phone check (ASTRA-18): before a bank is connected, the customer
// proves the business phone with a texted 6-digit code.
//
// The server decides whether it is needed (`customer.phone.required_for_bank`)
// and enforces it at every bank endpoint (403 PHONE_VERIFICATION_REQUIRED), so
// this card is the way through, not the guard.
//
// Three screens:
//   * stepup — a phone verified on an earlier visit (`verifiedMasked`): the
//     code goes to that number with no new consent (ASTRA-22). `on_file` is
//     the lead's or a contact's number, not the verified one, so pre-filling
//     it here would make a returning customer re-consent and could replace the
//     number they verified. "Use a different number" opens the phone screen.
//   * phone — the number on file pre-filled and editable, and the consent
//     checkbox, unticked, whose label is the consent text exactly as the API
//     serves it (the server records that same text when the code is sent).
//     "Send code" stays disabled until the box is ticked.
//   * code — six digits, "Resend" after the server's cooldown (it resends the
//     way the last code was asked for), and "Use a different number".
//
// Success hands the fresh phone block up; Step 2 then collapses this card to
// "Phone verified" and shows the connect buttons.

import { useEffect, useMemo, useState } from 'react'
import { useI18n } from '../../context/I18nContext'
import FormField from '../../components/FormField'
import { inputCls, errorCls } from './inputs'
import { getPhoneConsent, requestPhoneCode, verifyPhoneCode } from './api'

function PhoneIcon() {
  return (
    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 1.5H8.25A2.25 2.25 0 006 3.75v16.5a2.25 2.25 0 002.25 2.25h7.5A2.25 2.25 0 0018 20.25V3.75a2.25 2.25 0 00-2.25-2.25H13.5m-3 0V3h3V1.5m-3 0h3m-3 18.75h3" />
    </svg>
  )
}

// API refusal code → message key. Anything unknown reads as "could not send".
const REQUEST_ERRORS = {
  INVALID_PHONE: 'errInvalidPhone',
  CONSENT_REQUIRED: 'errConsent',
  NO_VERIFIED_PHONE: 'errNoVerifiedPhone',
  COOLDOWN: 'errCooldown',
  RATE_LIMITED: 'errRateLimited',
  UNAVAILABLE: 'errUnavailable',
}

const VERIFY_ERRORS = {
  INVALID_CODE: 'errInvalidCode',
  EXPIRED: 'errExpired',
  LOCKED: 'errLocked',
}

const fill = (text, values) =>
  Object.entries(values).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), text)

// The consent text names both links as plain URLs; they become anchors here,
// so what the customer reads is still exactly the recorded text.
function ConsentText({ consent }) {
  const parts = useMemo(() => {
    const urls = [consent.terms_url, consent.privacy_url].filter(Boolean)
    if (urls.length === 0) return [consent.text]
    const escaped = urls.map((u) => u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    return consent.text.split(new RegExp(`(${escaped.join('|')})`))
  }, [consent])

  return parts.map((part, i) =>
    part === consent.terms_url || part === consent.privacy_url ? (
      <a
        key={i}
        href={part}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary underline underline-offset-2 break-all"
        onClick={(e) => e.stopPropagation()}
      >
        {part}
      </a>
    ) : (
      <span key={i}>{part}</span>
    ),
  )
}

export function PhoneVerified({ masked }) {
  const { t } = useI18n()
  return (
    <div className="flex items-center gap-3 rounded-xl border border-green-200 bg-green-50 px-4 py-3" data-role="phone-verified">
      <span className="w-2 h-2 rounded-full bg-green-500 shrink-0" aria-hidden="true" />
      <p className="text-xs text-gray-700 min-w-0">
        <span className="font-semibold text-gray-900">{t('attention.phone.verified')}</span>
        {masked && <> · {masked}</>}
      </p>
    </div>
  )
}

export default function PhoneVerify({ token, onFile, verifiedMasked, onVerified }) {
  const { t, lang } = useI18n()
  const [screen, setScreen] = useState(verifiedMasked ? 'stepup' : 'phone')
  // How the open code was asked for, so "Resend" asks the same way.
  const [stepUp, setStepUp] = useState(false)
  const [number, setNumber] = useState(onFile || '')
  const [agreed, setAgreed] = useState(false)
  const [consent, setConsent] = useState(null)
  const [consentFailed, setConsentFailed] = useState(false)
  const [code, setCode] = useState('')
  const [sent, setSent] = useState(null) // { masked, expiresIn }
  const [resendAt, setResendAt] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [phoneInvalid, setPhoneInvalid] = useState(false)

  // The wording follows the portal's language; a changed text needs a fresh tick.
  const loadConsent = async () => {
    setConsentFailed(false)
    try {
      const { ok, data } = await getPhoneConsent(token, lang)
      if (ok && data?.consent?.text) {
        setConsent((prev) => {
          if (prev && prev.version !== data.consent.version) setAgreed(false)
          return data.consent
        })
      } else {
        setConsentFailed(true)
      }
    } catch {
      setConsentFailed(true)
    }
  }

  useEffect(() => {
    loadConsent()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, lang])

  // Ticks only while a resend is being waited for.
  const waiting = screen === 'code' && resendAt > now
  useEffect(() => {
    if (!waiting) return undefined
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [waiting])

  // `asStepUp`: a code to the verified phone — no number, no consent version.
  const sendCode = async (asStepUp) => {
    if (busy) return
    if (!asStepUp && (!agreed || !consent)) return
    setError(null)
    if (!asStepUp && !number.trim()) {
      setPhoneInvalid(true)
      setError(t('attention.phone.errInvalidPhone'))
      return
    }

    setBusy(true)
    try {
      const { ok, data } = await requestPhoneCode(
        token,
        asStepUp ? { locale: lang } : { phone: number, consentVersion: consent.version, locale: lang },
      )

      if (ok && data?.success) {
        setStepUp(asStepUp)
        setSent({ masked: data.phone?.masked, expiresIn: data.expires_in })
        setResendAt(Date.now() + (data.resend_after ?? 60) * 1000)
        setNow(Date.now())
        setCode('')
        setScreen('code')
        return
      }

      if (data?.code === 'CONSENT_REQUIRED') {
        // The wording changed under the open page, or (step-up) an operator
        // recorded a withdrawal: show the current wording, untick.
        setAgreed(false)
        setScreen('phone')
        loadConsent()
      } else if (data?.code === 'NO_VERIFIED_PHONE') {
        // A step-up with nothing verified any more: enrol instead.
        setScreen('phone')
      } else if (data?.code === 'INVALID_PHONE') {
        setPhoneInvalid(true)
        setScreen('phone')
      }
      setError(t(`attention.phone.${REQUEST_ERRORS[data?.code] || 'errUnavailable'}`))
    } catch {
      setError(t('attention.phone.errUnavailable'))
    } finally {
      setBusy(false)
    }
  }

  const submitCode = async (e) => {
    e.preventDefault()
    if (busy) return
    setError(null)

    const digits = code.replace(/\D/g, '')
    if (digits.length !== 6) {
      setError(t('attention.phone.errCodeFormat'))
      return
    }

    setBusy(true)
    try {
      const { ok, data } = await verifyPhoneCode(token, digits)
      if (ok && data?.success) {
        onVerified(data.phone)
        return
      }
      setError(t(`attention.phone.${VERIFY_ERRORS[data?.code] || 'errUnavailable'}`))
    } catch {
      setError(t('attention.phone.errUnavailable'))
    } finally {
      setBusy(false)
    }
  }

  const differentNumber = () => {
    setScreen('phone')
    setCode('')
    setError(null)
  }

  const secondsLeft = Math.max(0, Math.ceil((resendAt - now) / 1000))
  const minutes = Math.max(1, Math.round((sent?.expiresIn ?? 600) / 60))

  const primaryBtn = `px-5 py-2.5 text-sm font-semibold text-white bg-primary hover:bg-secondary rounded-lg
                      shadow-ds-sm transition-colors duration-ds-normal cursor-pointer
                      focus:outline-none focus:ring-2 focus:ring-primary/30
                      disabled:opacity-60 disabled:cursor-not-allowed`
  const quietBtn = `text-xs font-medium text-gray-600 hover:text-gray-900 underline underline-offset-2
                    transition-colors duration-ds-normal focus:outline-none focus:ring-2
                    focus:ring-gray-300 rounded disabled:no-underline disabled:text-gray-400
                    disabled:cursor-not-allowed`

  return (
    <div className="bg-white rounded-2xl border border-gray-200 shadow-ds-sm p-6 sm:p-8" data-role="phone-verify" data-screen={screen}>
      <div className="flex items-start gap-4 max-w-2xl">
        <span className="w-10 h-10 rounded-full bg-blue-50 border border-blue-200 text-primary flex items-center justify-center shrink-0">
          <PhoneIcon />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-gray-900">{t('attention.phone.title')}</p>

          {screen === 'stepup' ? (
            <>
              <p className="text-sm text-gray-500 mt-1 leading-relaxed">
                {fill(t('attention.phone.stepupBody'), { masked: verifiedMasked || '' })}
              </p>

              {error && <p className="text-sm text-red-600 mt-3" role="alert">{error}</p>}

              <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-3">
                <button type="button" onClick={() => sendCode(true)} disabled={busy} className={primaryBtn}>
                  {busy ? t('attention.phone.sending') : t('attention.phone.send')}
                </button>
                <button type="button" onClick={differentNumber} disabled={busy} className={quietBtn}>
                  {t('attention.phone.differentNumber')}
                </button>
              </div>
            </>
          ) : screen === 'phone' ? (
            <>
              <p className="text-sm text-gray-500 mt-1 leading-relaxed">{t('attention.phone.lead')}</p>

              <div className="mt-4 max-w-sm">
                <FormField label={t('attention.phone.phoneLabel')}>
                  <input
                    className={`${inputCls} ${phoneInvalid ? errorCls : ''}`}
                    type="tel"
                    inputMode="tel"
                    autoComplete="tel-national"
                    placeholder="(555) 555-1234"
                    value={number}
                    onChange={(e) => { setNumber(e.target.value); setPhoneInvalid(false) }}
                  />
                </FormField>
              </div>

              {consent ? (
                <label className="mt-4 flex items-start gap-3 cursor-pointer max-w-xl">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 shrink-0 rounded border-gray-300 text-primary focus:ring-primary/30"
                    checked={agreed}
                    onChange={(e) => setAgreed(e.target.checked)}
                    data-role="sms-consent"
                  />
                  <span className="text-xs text-gray-600 leading-relaxed">
                    <ConsentText consent={consent} />
                    {consent.locale !== lang && (
                      <span className="block mt-1 text-gray-400">{t('attention.phone.consentEnglishNote')}</span>
                    )}
                  </span>
                </label>
              ) : (
                <p className="mt-4 text-xs text-gray-400" role={consentFailed ? 'alert' : undefined}>
                  {consentFailed ? t('attention.phone.consentUnavailable') : t('attention.phone.consentLoading')}
                </p>
              )}

              {error && <p className="text-sm text-red-600 mt-3" role="alert">{error}</p>}

              <button
                type="button"
                onClick={() => sendCode(false)}
                disabled={busy || !agreed || !consent}
                className={`mt-5 ${primaryBtn}`}
              >
                {busy ? t('attention.phone.sending') : t('attention.phone.send')}
              </button>
            </>
          ) : (
            <>
              <p className="text-sm text-gray-500 mt-1 leading-relaxed">
                {fill(t('attention.phone.codeBody'), { masked: sent?.masked || '', minutes })}
              </p>

              <form onSubmit={submitCode} className="mt-4 space-y-3 max-w-sm" noValidate>
                <FormField label={t('attention.phone.codeLabel')}>
                  <input
                    className={`${inputCls} ${error ? errorCls : ''} tracking-widest`}
                    autoComplete="one-time-code"
                    inputMode="numeric"
                    placeholder="123456"
                    maxLength={6}
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    autoFocus
                  />
                </FormField>

                {error && <p className="text-sm text-red-600" role="alert">{error}</p>}

                <button type="submit" disabled={busy} className={primaryBtn}>
                  {busy ? t('attention.phone.verifying') : t('attention.phone.verify')}
                </button>
              </form>

              <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2">
                <button type="button" onClick={() => sendCode(stepUp)} disabled={busy || secondsLeft > 0} className={quietBtn}>
                  {secondsLeft > 0
                    ? fill(t('attention.phone.resendIn'), { s: secondsLeft })
                    : t('attention.phone.resend')}
                </button>
                <button type="button" onClick={differentNumber} disabled={busy} className={quietBtn}>
                  {t('attention.phone.differentNumber')}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
