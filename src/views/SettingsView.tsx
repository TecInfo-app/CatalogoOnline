import React, { useState, useEffect } from 'react';
import { Settings, CreditCard, Check, AlertCircle, ShieldAlert, ShieldCheck, Globe, CheckCircle, Lock, Copy } from 'lucide-react';
import { getStoreProfile, saveStoreProfile } from '../lib/store';
import { StoreProfile } from '../types';
import { BACKEND_WORKER_URL, getAsaasEnvSlug, getBackendAuthHeaders, getExpectedAsaasSecretNames } from '../lib/backend-api';
import { auth } from '../lib/firebase';

interface SettingsViewProps {
  userEmail: string;
}

export function SettingsView({ userEmail }: SettingsViewProps) {
  const [profile, setProfile] = useState<StoreProfile>({
    name: '',
    phone: '',
    email: '',
    bio: '',
    shopName: '',
    shopNumber: '',
    logoUrl: '',
    abacatePayEnabled: false,
    asaasEnabled: false,
    asaasEnvironment: 'sandbox'
  });

  const [savedSuccess, setSavedSuccess] = useState(false);
  const [testStatus, setTestStatus] = useState<{
    status: 'idle' | 'loading' | 'success' | 'error';
    message: string;
  }>({ status: 'idle', message: '' });

  const [asaasTestStatus, setAsaasTestStatus] = useState<{
    status: 'idle' | 'loading' | 'success' | 'error';
    message: string;
  }>({ status: 'idle', message: '' });

  const [copiedSecretField, setCopiedSecretField] = useState<string | null>(null);
  const [storeSecretsStatus, setStoreSecretsStatus] = useState<{
    loaded: boolean;
    asaasProductionConfigured: boolean;
    asaasProductionHint: string;
    asaasProductionSource: string;
    asaasSandboxConfigured: boolean;
    asaasSandboxHint: string;
    asaasSandboxSource: string;
  } | null>(null);

  const expectedSecrets = getExpectedAsaasSecretNames(userEmail);

  const refreshStoreSecretsStatus = async () => {
    if (!auth.currentUser) return;
    try {
      const headers = await getBackendAuthHeaders(userEmail);
      const res = await fetch(`${BACKEND_WORKER_URL}/api/store/secrets`, {
        method: 'GET',
        headers
      });
      if (res.ok) {
        const data = await res.json();
        setStoreSecretsStatus({
          loaded: true,
          asaasProductionConfigured: Boolean(data.asaasProductionConfigured),
          asaasProductionHint: data.asaasProductionHint || '',
          asaasProductionSource: data.asaasProductionSource || 'none',
          asaasSandboxConfigured: Boolean(data.asaasSandboxConfigured),
          asaasSandboxHint: data.asaasSandboxHint || '',
          asaasSandboxSource: data.asaasSandboxSource || 'none',
        });
      }
    } catch {
      // Ignore silent status check failures (e.g. Worker still pending deploy)
    }
  };

  useEffect(() => {
    const loadProfile = () => {
      const data = getStoreProfile(userEmail);
      setProfile({
        ...data,
        asaasEnabled: data.asaasEnabled || false,
        asaasEnvironment: data.asaasEnvironment || 'sandbox'
      });
    };
    loadProfile();
    refreshStoreSecretsStatus();

    window.addEventListener('vitrine_pay_data_synced', loadProfile);
    return () => window.removeEventListener('vitrine_pay_data_synced', loadProfile);
  }, [userEmail]);

  const handleCopySecretName = async (fieldKey: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedSecretField(fieldKey);
      setTimeout(() => setCopiedSecretField(null), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleToggle = () => {
    setProfile(prev => ({
      ...prev,
      abacatePayEnabled: !prev.abacatePayEnabled
    }));
  };

  const handleAsaasToggle = () => {
    setProfile(prev => ({
      ...prev,
      asaasEnabled: !prev.asaasEnabled
    }));
  };

  const handleAsaasEnvironmentChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setProfile(prev => ({
      ...prev,
      asaasEnvironment: e.target.value as 'sandbox' | 'production'
    }));
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    saveStoreProfile(userEmail, profile);
    refreshStoreSecretsStatus();
    setSavedSuccess(true);
    setTimeout(() => setSavedSuccess(false), 3000);
  };

  const testAsaasConnection = async () => {
    setAsaasTestStatus({ status: 'loading', message: 'Testando conexão segura com Asaas via backend...' });

    try {
      const envSlug = getAsaasEnvSlug(profile.asaasEnvironment);
      const headers = await getBackendAuthHeaders(userEmail);

      const response = await fetch(`${BACKEND_WORKER_URL}/api/asaas/${envSlug}/health`, {
        method: 'GET',
        headers
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        if (response.status === 404) {
          throw new Error(
            'O Cloudflare Worker ainda está na versão anterior. Atualize o worker.js no painel da Cloudflare para ativar o endpoint seguro.'
          );
        }
        throw new Error(data?.error || `Erro na API do Asaas (${response.status})`);
      }

      setAsaasTestStatus({
        status: 'success',
        message: `Conectado ao Asaas (${envSlug === 'production' ? 'Produção' : 'Sandbox'}) pelo servidor backend com sucesso! Nenhuma chave foi exposta no navegador.`
      });
      refreshStoreSecretsStatus();
    } catch (err: any) {
      console.error('Asaas connection test failed', err);
      setAsaasTestStatus({
        status: 'error',
        message: `Falha na conexão: ${err.message || 'Verifique se o Cloudflare Worker foi atualizado e se o Secret desta loja está configurado no Cloudflare.'}`
      });
    }
  };

  const testConnection = async () => {
    setTestStatus({ status: 'loading', message: 'Testando conexão via backend...' });

    try {
      const headers = await getBackendAuthHeaders(userEmail);
      const response = await fetch(`${BACKEND_WORKER_URL}/api/abacatepay/health`, {
        method: 'GET',
        headers
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        if (response.status === 404) {
          throw new Error(
            'O Cloudflare Worker ainda está na versão anterior. Atualize o worker.js no painel da Cloudflare.'
          );
        }
        throw new Error(data?.error || `Erro na API (${response.status})`);
      }

      setTestStatus({
        status: 'success',
        message: 'Conectado ao AbacatePay pelo servidor backend com sucesso!'
      });
    } catch (err: any) {
      console.error('AbacatePay connection test failed', err);
      setTestStatus({
        status: 'error',
        message: `Não foi possível conectar: ${err.message || 'Verifique a variável ABACATEPAY_API_KEY no Cloudflare Worker.'}`
      });
    }
  };

  return (
    <div className="animate-in fade-in duration-300 space-y-6 pb-20 md:pb-6">
      
      {/* HEADER SECTION */}
      <div className="flex flex-col gap-1.5 pt-4">
        <div className="flex items-center gap-1.5 text-[#851b42]">
          <Settings size={16} />
          <span className="text-[10px] font-bold uppercase tracking-wider">Configurações do Sistema</span>
        </div>
        <h1 className="text-xl font-black text-slate-800 tracking-tight uppercase">Configurações</h1>
        <p className="text-xs text-slate-500 leading-relaxed">
          Configure as integrações de pagamento e opções avançadas para o seu catálogo de vendas online.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        
        {/* PAYMENT INTEGRATIONS CARD */}
        <form onSubmit={handleSave} className="lg:col-span-2 bg-white rounded-3xl border border-slate-100 p-6 md:p-8 shadow-sm space-y-6">
          <div className="flex items-center gap-3 border-b border-slate-100 pb-4">
            <div className="p-2.5 bg-emerald-50 text-emerald-600 rounded-2xl">
              <CreditCard size={20} />
            </div>
            <div>
              <h2 className="text-sm font-extrabold text-slate-800 uppercase tracking-wide">
                Integração AbacatePay
              </h2>
              <p className="text-[10px] text-slate-400 font-semibold uppercase tracking-wider">
                Pagamentos por Pix e Cartão no Catálogo
              </p>
            </div>
          </div>

          <div className="space-y-5">
            {/* ENABLE/DISABLE TOGGLE */}
            <div className="flex items-center justify-between p-4 bg-slate-50 rounded-2xl border border-slate-100">
              <div className="space-y-0.5">
                <span className="text-xs font-bold text-slate-800 block">Ativar checkout AbacatePay</span>
                <span className="text-[10px] text-slate-400 leading-relaxed max-w-sm block font-medium">
                  Se ativado, seus clientes poderão pagar seus pedidos diretamente com Pix ou Cartão de Crédito.
                </span>
              </div>
              
              <button
                type="button"
                onClick={handleToggle}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                  profile.abacatePayEnabled ? 'bg-emerald-500' : 'bg-slate-200'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                    profile.abacatePayEnabled ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {profile.abacatePayEnabled && (
              <div className="p-4 bg-emerald-50/50 rounded-2xl border border-emerald-100/70 space-y-3">
                <div className="flex items-start gap-2.5">
                  <Lock size={15} className="text-emerald-700 shrink-0 mt-0.5" />
                  <div className="space-y-1 text-[11px] text-emerald-900">
                    <span className="font-bold block">Chave protegida no servidor (Backend)</span>
                    <p className="text-[10px] text-emerald-800/80 leading-relaxed font-medium">
                      Por segurança, a chave <code className="bg-emerald-100 px-1 py-0.5 rounded font-mono">ABACATEPAY_API_KEY</code> não fica salva no navegador e deve estar cadastrada nas variáveis secretas do Cloudflare Worker.
                    </p>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-2 border-t border-emerald-100/60">
                  <span className="text-[10px] font-bold text-slate-600 uppercase tracking-wider block">
                    Testar Configuração
                  </span>
                  <button
                    type="button"
                    onClick={testConnection}
                    className="px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-xl text-[10px] font-black transition-all cursor-pointer shadow-sm flex items-center gap-1"
                  >
                    <Globe size={11} /> Testar Conexão
                  </button>
                </div>

                {testStatus.status !== 'idle' && (
                  <div className={`p-3 rounded-xl flex items-start gap-2 text-[11px] ${
                    testStatus.status === 'loading' ? 'bg-blue-50 text-blue-700 border border-blue-100/50' :
                    testStatus.status === 'success' ? 'bg-emerald-50 text-emerald-700 border border-emerald-100/50' :
                    'bg-amber-50 text-amber-700 border border-amber-100/50'
                  }`}>
                    {testStatus.status === 'loading' && (
                      <div className="w-3.5 h-3.5 border-2 border-blue-700 border-t-transparent rounded-full animate-spin shrink-0 mt-0.5" />
                    )}
                    {testStatus.status === 'success' && <CheckCircle size={14} className="shrink-0 text-emerald-600 mt-0.5" />}
                    {testStatus.status === 'error' && <AlertCircle size={14} className="shrink-0 text-amber-600 mt-0.5" />}
                    <div className="font-semibold flex-1 leading-relaxed">
                      {testStatus.message}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* ASAAS CONFIGURATION */}
          <div className="pt-6 border-t border-slate-100 space-y-6">
            <div className="flex items-center gap-3 border-b border-slate-100 pb-4">
              <div className="p-2.5 bg-blue-50 text-blue-600 rounded-2xl">
                <CreditCard size={20} />
              </div>
              <div>
                <h2 className="text-sm font-extrabold text-slate-800 uppercase tracking-wide">
                  Integração Asaas
                </h2>
                <p className="text-[10px] text-slate-400 font-semibold uppercase tracking-wider">
                  Boleto Parcelado e Recorrência via Backend Seguro
                </p>
              </div>
            </div>

            <div className="space-y-5">
              {/* ENABLE/DISABLE TOGGLE */}
              <div className="flex items-center justify-between p-4 bg-slate-50 rounded-2xl border border-slate-100">
                <div className="space-y-0.5">
                  <span className="text-xs font-bold text-slate-800 block">Ativar integração Asaas</span>
                  <span className="text-[10px] text-slate-400 leading-relaxed max-w-sm block font-medium">
                    Se ativado, você poderá gerar boletos parcelados diretamente na criação de pedidos com cálculo automático.
                  </span>
                </div>
                
                <button
                  type="button"
                  onClick={handleAsaasToggle}
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                    profile.asaasEnabled ? 'bg-blue-500' : 'bg-slate-200'
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                      profile.asaasEnabled ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              {/* ENVIRONMENT & PER-STORE CLOUDFLARE SECRET GUIDE */}
              <div className={`space-y-4 transition-all duration-300 ${profile.asaasEnabled ? 'opacity-100' : 'opacity-50 pointer-events-none'}`}>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
                  <div className="md:col-span-2 p-4 bg-blue-50/70 border border-blue-100 rounded-2xl space-y-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 text-blue-900">
                        <ShieldCheck size={15} className="text-blue-600 shrink-0" />
                        <span className="text-[11px] font-extrabold uppercase tracking-wide">
                          Configuração da API por Loja (Cloudflare Secret)
                        </span>
                      </div>
                      {storeSecretsStatus?.loaded && (
                        (() => {
                          const isProd = (profile.asaasEnvironment || 'sandbox') === 'production';
                          const isConfigured = isProd
                            ? storeSecretsStatus.asaasProductionConfigured
                            : storeSecretsStatus.asaasSandboxConfigured;
                          const hint = isProd
                            ? storeSecretsStatus.asaasProductionHint
                            : storeSecretsStatus.asaasSandboxHint;
                          return isConfigured ? (
                            <span className="text-[9px] font-extrabold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full">
                              Ativa no servidor ({hint})
                            </span>
                          ) : (
                            <span className="text-[9px] font-extrabold bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full">
                              Aguardando Secret no Cloudflare
                            </span>
                          );
                        })()
                      )}
                    </div>
                    <p className="text-[10px] text-blue-900/80 leading-relaxed font-medium">
                      Por segurança, a chave do Asaas nunca é digitada no navegador. Crie um <strong>Secret</strong> no Cloudflare Worker usando o nome exclusivo desta loja (<span className="font-bold">{userEmail}</span>) para que cada loja use a sua própria conta Asaas:
                    </p>
                  </div>

                  {/* ENVIRONMENT */}
                  <div className="space-y-1.5">
                    <label className="text-[11px] font-bold text-slate-500 uppercase tracking-wider block">
                      Ambiente Ativo
                    </label>
                    <select
                      value={profile.asaasEnvironment || 'sandbox'}
                      onChange={handleAsaasEnvironmentChange}
                      disabled={!profile.asaasEnabled}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs text-slate-700 outline-none focus:border-blue-500 focus:bg-white transition-all font-semibold"
                    >
                      <option value="sandbox">Sandbox (Homologação)</option>
                      <option value="production">Produção (Real)</option>
                    </select>
                  </div>
                </div>

                {/* EXACT SECRET NAMES FOR THIS STORE */}
                <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200/70 space-y-3">
                  <span className="text-[10px] font-extrabold text-slate-600 uppercase tracking-wider block">
                    Nomes exatos dos Secrets para esta loja ({userEmail})
                  </span>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {/* PRODUCTION SECRET NAME */}
                    <div className={`p-3 rounded-xl border transition-all ${
                      (profile.asaasEnvironment || 'sandbox') === 'production'
                        ? 'bg-white border-blue-300 shadow-sm'
                        : 'bg-white/60 border-slate-200'
                    }`}>
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-[10px] font-black uppercase tracking-wider text-blue-800">
                          Produção (Real)
                        </span>
                        {(profile.asaasEnvironment || 'sandbox') === 'production' && (
                          <span className="text-[9px] font-bold bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded">
                            Selecionado
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <code className="flex-1 text-[10px] font-mono font-bold text-slate-800 bg-slate-100 px-2 py-1.5 rounded-lg break-all select-all">
                          {expectedSecrets.production}
                        </code>
                        <button
                          type="button"
                          onClick={() => handleCopySecretName('prod', expectedSecrets.production)}
                          className="px-2.5 py-1.5 bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-lg text-[10px] font-bold flex items-center gap-1 shrink-0 cursor-pointer"
                          title="Copiar nome do Secret de Produção"
                        >
                          {copiedSecretField === 'prod' ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
                          {copiedSecretField === 'prod' ? 'Copiado' : 'Copiar'}
                        </button>
                      </div>
                    </div>

                    {/* SANDBOX SECRET NAME */}
                    <div className={`p-3 rounded-xl border transition-all ${
                      (profile.asaasEnvironment || 'sandbox') === 'sandbox'
                        ? 'bg-white border-blue-300 shadow-sm'
                        : 'bg-white/60 border-slate-200'
                    }`}>
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-[10px] font-black uppercase tracking-wider text-slate-700">
                          Sandbox (Testes)
                        </span>
                        {(profile.asaasEnvironment || 'sandbox') === 'sandbox' && (
                          <span className="text-[9px] font-bold bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded">
                            Selecionado
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <code className="flex-1 text-[10px] font-mono font-bold text-slate-800 bg-slate-100 px-2 py-1.5 rounded-lg break-all select-all">
                          {expectedSecrets.sandbox}
                        </code>
                        <button
                          type="button"
                          onClick={() => handleCopySecretName('sandbox', expectedSecrets.sandbox)}
                          className="px-2.5 py-1.5 bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-lg text-[10px] font-bold flex items-center gap-1 shrink-0 cursor-pointer"
                          title="Copiar nome do Secret de Sandbox"
                        >
                          {copiedSecretField === 'sandbox' ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
                          {copiedSecretField === 'sandbox' ? 'Copiado' : 'Copiar'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* STEP-BY-STEP INSTRUCTIONS */}
                  <div className="pt-2 border-t border-slate-200/80 space-y-1.5 text-[10px] text-slate-600 font-medium leading-relaxed">
                    <span className="font-extrabold text-slate-700 block uppercase tracking-wider text-[9px]">
                      Como cadastrar o Secret na Cloudflare:
                    </span>
                    <ol className="list-decimal list-inside space-y-1">
                      <li>Acesse o painel da <strong>Cloudflare</strong> &rarr; <strong>Workers &amp; Pages</strong> &rarr; abra o Worker <code className="bg-slate-200/70 px-1 rounded font-mono">vercos</code>.</li>
                      <li>Entre em <strong>Settings</strong> (Configurações) &rarr; <strong>Variables and Secrets</strong> &rarr; clique em <strong>+ Add</strong>.</li>
                      <li>Em <strong>Type</strong>, selecione <strong>Secret</strong> (para ficar criptografado).</li>
                      <li>Em <strong>Variable name</strong>, cole o nome exclusivo acima (<code className="bg-slate-200/70 px-1 rounded font-mono">{(profile.asaasEnvironment || 'sandbox') === 'production' ? expectedSecrets.production : expectedSecrets.sandbox}</code>).</li>
                      <li>Em <strong>Value</strong>, cole a Chave de API gerada no painel do Asaas desta loja e clique em <strong>Deploy / Save</strong>.</li>
                    </ol>
                    <p className="text-[9px] text-slate-400 pt-1">
                      Regra automática multi-loja: o prefixo <code className="font-mono">ASAAS_PROD_</code> ou <code className="font-mono">ASAAS_SANDBOX_</code> seguido do e-mail da loja em maiúsculas trocando pontos e <code className="font-mono">@</code> por <code className="font-mono">_</code> garante que cada loja use a sua própria API.
                    </p>
                  </div>
                </div>

                {/* TEST CONNECTION FOR ASAAS */}
                <div className="p-4 bg-slate-50 rounded-2xl border border-slate-100 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-bold text-slate-600 uppercase tracking-wider block">
                      Testar Integração Asaas (via Backend)
                    </span>
                    <button
                      type="button"
                      onClick={testAsaasConnection}
                      className="px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-xl text-[10px] font-black transition-all cursor-pointer shadow-sm flex items-center gap-1"
                    >
                      <Globe size={11} /> Testar Conexão Asaas
                    </button>
                  </div>

                  {asaasTestStatus.status !== 'idle' && (
                    <div className={`p-3 rounded-xl flex items-start gap-2 text-[11px] ${
                      asaasTestStatus.status === 'loading' ? 'bg-blue-50 text-blue-700 border border-blue-100/50' :
                      asaasTestStatus.status === 'success' ? 'bg-emerald-50 text-emerald-700 border border-emerald-100/50' :
                      'bg-amber-50 text-amber-700 border border-amber-100/50'
                    }`}>
                      {asaasTestStatus.status === 'loading' && (
                        <div className="w-3.5 h-3.5 border-2 border-blue-700 border-t-transparent rounded-full animate-spin shrink-0 mt-0.5" />
                      )}
                      {asaasTestStatus.status === 'success' && <CheckCircle size={14} className="shrink-0 text-emerald-600 mt-0.5" />}
                      {asaasTestStatus.status === 'error' && <AlertCircle size={14} className="shrink-0 text-amber-600 mt-0.5" />}
                      <div className="font-semibold flex-1 leading-relaxed">
                        {asaasTestStatus.message}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* FORM CONTROLS */}
          <div className="flex items-center justify-between pt-4 border-t border-slate-100">
            {savedSuccess && (
              <div className="flex items-center gap-1 text-emerald-600 text-xs font-bold animate-in fade-in slide-in-from-left-2">
                <Check size={16} /> Configurações salvas!
              </div>
            )}
            <button
              type="submit"
              className="px-6 py-2.5 bg-[#851b42] hover:bg-[#5e132e] text-white rounded-xl text-xs font-bold transition-all shadow-md cursor-pointer flex items-center gap-1 ml-auto"
            >
              <Check size={14} /> Salvar Configurações
            </button>
          </div>
        </form>

        {/* SIDE BAR DETAILS */}
        <div className="bg-slate-50 rounded-3xl p-6 border border-slate-100 space-y-5">
          <h3 className="text-xs font-extrabold text-slate-800 uppercase tracking-wide">
            Como funciona a arquitetura segura?
          </h3>
          
          <ul className="space-y-4 text-[11px] text-slate-600 leading-relaxed font-semibold">
            <li className="flex gap-2">
              <span className="w-5 h-5 bg-[#851b42] text-white flex items-center justify-center rounded-full text-[10px] shrink-0 font-bold">1</span>
              <div>
                <strong className="text-slate-800 block mb-0.5">Chaves apenas no Servidor</strong>
                As chaves secretas do Asaas e AbacatePay ficam exclusivamente no Cloudflare Worker, nunca no código do site ou navegador.
              </div>
            </li>
            <li className="flex gap-2">
              <span className="w-5 h-5 bg-[#851b42] text-white flex items-center justify-center rounded-full text-[10px] shrink-0 font-bold">2</span>
              <div>
                <strong className="text-slate-800 block mb-0.5">Requisições Autenticadas</strong>
                O aplicativo envia apenas o token da sua sessão autenticada ao Worker, que valida seu acesso antes de falar com o Asaas.
              </div>
            </li>
            <li className="flex gap-2">
              <span className="w-5 h-5 bg-[#851b42] text-white flex items-center justify-center rounded-full text-[10px] shrink-0 font-bold">3</span>
              <div>
                <strong className="text-slate-800 block mb-0.5">Sem Cabeçalhos de Navegador</strong>
                O Worker realiza a chamada servidor-para-servidor limpa, sem repassar Referer ou Origin do navegador para a API do Asaas.
              </div>
            </li>
          </ul>

          <div className="p-4 bg-amber-50/50 rounded-2xl border border-amber-100/50 flex gap-2.5">
            <ShieldAlert size={16} className="text-amber-600 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <span className="text-[10px] font-bold text-amber-800 block">Ambiente de Simulação</span>
              <p className="text-[9px] text-amber-700 leading-relaxed font-semibold">
                Se a integração estiver desativada ou sem chave configurada no Worker, o sistema gera faturas em modo de simulação para que suas vendas e testes nunca travem.
              </p>
            </div>
          </div>
        </div>

      </div>
    </div>
  );
}
