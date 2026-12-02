import { Icon } from "@/components/icon";

interface FlashMessagesProps {
  error: string;
  notice: string;
  onDismissError: () => void;
  onDismissNotice: () => void;
}

/** Erros exigem atenção; avisos informativos não afirmam sucesso financeiro. */
export function FlashMessages({ error, notice, onDismissError, onDismissNotice }: FlashMessagesProps) {
  return (
    <>
      {error ? (
        <div className="message message-error" role="alert">
          <Icon name="info" size={18}/>
          <span>{error}</span>
          <button type="button" aria-label="Fechar mensagem de erro" onClick={onDismissError}><Icon name="close" size={16}/></button>
        </div>
      ) : null}
      <div aria-live="polite" aria-atomic="true">
        {notice ? (
          <div className="message message-notice">
            <Icon name="info" size={18}/>
            <span>{notice}</span>
            <button type="button" aria-label="Fechar aviso" onClick={onDismissNotice}><Icon name="close" size={16}/></button>
          </div>
        ) : null}
      </div>
    </>
  );
}
