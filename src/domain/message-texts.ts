import type { Locale } from './events.js';

/** The words of one message. {{name}} is a variable. A text for sms or push means the message can go there too. */
export interface MessageText {
  subject: string;
  heading: string;
  intro: string;
  /** Goes before the code of a sign-in in the plain text. */
  codeLabel?: string;
  button?: string;
  note?: string;
  footer: string;
  sms?: string;
  push?: string;
}

const STAFF_FOOTER = {
  es: 'Uso interno. Si no tienes acceso, pide ayuda a tu responsable.',
  gl: 'Uso interno. Se non tes acceso, pide axuda ao teu responsable.',
};
const CUSTOMER_FOOTER = {
  es: 'Recibes este correo porque tienes una cuenta en Bar Praza.',
  gl: 'Recibes este correo porque tes unha conta en Bar Praza.',
};
const BAR_FOOTER = { es: 'Gracias por venir a Bar Praza.', gl: 'Grazas por vir a Bar Praza.' };

const PASSWORD_RESET = {
  es: {
    subject: 'Restablece tu contraseña de Bar Praza',
    heading: 'Restablece tu contraseña',
    intro: 'Pulsa el botón para crear una contraseña nueva.',
    button: 'Crear contraseña nueva',
    note: 'Caduca en 30 minutos. Si no lo pediste, ignora este correo.',
  },
  gl: {
    subject: 'Restablece o teu contrasinal de Bar Praza',
    heading: 'Restablece o teu contrasinal',
    intro: 'Preme o botón para crear un contrasinal novo.',
    button: 'Crear contrasinal novo',
    note: 'Caduca en 30 minutos. Se non o pediches, ignora este correo.',
  },
};

export const MESSAGE_TEXTS = {
  staff_magic_link: {
    es: {
      subject: 'Tu código para entrar a Bar Praza',
      heading: 'Tu código de acceso',
      intro: 'Introduce este código en la pantalla de acceso. Caduca en 15 minutos.',
      codeLabel: 'Tu código:',
      note: 'Si no has pedido este código, ignora este correo.',
      footer: STAFF_FOOTER.es,
    },
    gl: {
      subject: 'O teu código para entrar en Bar Praza',
      heading: 'O teu código de acceso',
      intro: 'Introduce este código na pantalla de acceso. Caduca en 15 minutos.',
      codeLabel: 'O teu código:',
      note: 'Se non pediches este código, ignora este correo.',
      footer: STAFF_FOOTER.gl,
    },
  },
  staff_invitation: {
    es: {
      subject: 'Te han invitado al equipo de Bar Praza',
      heading: 'Bienvenido al equipo',
      intro: 'Pulsa el botón para elegir tu contraseña y tu PIN de cuatro dígitos.',
      button: 'Crear mi acceso',
      note: 'Caduca en 48 horas y solo se puede usar una vez.',
      footer: 'Uso interno. Si no esperabas esta invitación, ignora este correo.',
    },
    gl: {
      subject: 'Convidáronte ao equipo de Bar Praza',
      heading: 'Benvido ao equipo',
      intro: 'Preme o botón para escoller o teu contrasinal e o teu PIN de catro díxitos.',
      button: 'Crear o meu acceso',
      note: 'Caduca en 48 horas e só se pode usar unha vez.',
      footer: 'Uso interno. Se non esperabas este convite, ignora este correo.',
    },
  },
  staff_password_reset: {
    es: { ...PASSWORD_RESET.es, footer: STAFF_FOOTER.es },
    gl: { ...PASSWORD_RESET.gl, footer: STAFF_FOOTER.gl },
  },
  staff_password_changed: {
    es: {
      subject: 'Tu contraseña de Bar Praza se ha cambiado',
      heading: 'Tu contraseña se ha cambiado',
      intro: 'Tu contraseña del panel se ha cambiado. Si no fuiste tú, avisa al encargado.',
      footer: STAFF_FOOTER.es,
    },
    gl: {
      subject: 'O teu contrasinal de Bar Praza cambiou',
      heading: 'O teu contrasinal cambiou',
      intro: 'O teu contrasinal do panel cambiou. Se non fuches ti, avisa ao encargado.',
      footer: STAFF_FOOTER.gl,
    },
  },
  customer_password_reset: {
    es: { ...PASSWORD_RESET.es, footer: CUSTOMER_FOOTER.es },
    gl: { ...PASSWORD_RESET.gl, footer: CUSTOMER_FOOTER.gl },
  },
  customer_email_change: {
    es: {
      subject: 'Confirma tu nuevo correo de Bar Praza',
      heading: 'Confirma tu nuevo correo',
      intro: 'Pulsa el botón para usar esta dirección en tu cuenta.',
      button: 'Confirmar correo',
      note: 'Caduca en 24 horas. Si no lo pediste, ignora este correo.',
      footer: 'Recibes este correo porque alguien pidió usar esta dirección en Bar Praza.',
    },
    gl: {
      subject: 'Confirma o teu novo correo de Bar Praza',
      heading: 'Confirma o teu novo correo',
      intro: 'Preme o botón para usar este enderezo na túa conta.',
      button: 'Confirmar correo',
      note: 'Caduca en 24 horas. Se non o pediches, ignora este correo.',
      footer: 'Recibes este correo porque alguén pediu usar este enderezo en Bar Praza.',
    },
  },
  customer_account_exists: {
    es: {
      subject: 'Ya tienes una cuenta en Bar Praza',
      heading: 'Ya tienes una cuenta',
      intro:
        'Alguien ha intentado crear una cuenta con este correo, pero ya existe. Entra con tu contraseña o pide un enlace para restablecerla.',
      button: 'Entrar',
      footer: 'Si no fuiste tú, ignora este correo.',
    },
    gl: {
      subject: 'Xa tes unha conta en Bar Praza',
      heading: 'Xa tes unha conta',
      intro:
        'Alguén intentou crear unha conta con este correo, pero xa existe. Entra co teu contrasinal ou pide un enlace para restablecelo.',
      button: 'Entrar',
      footer: 'Se non foi ti, ignora este correo.',
    },
  },
  data_export: {
    es: {
      subject: 'Tu exportación de datos',
      heading: 'Tus datos están listos',
      intro: 'Pulsa el botón para descargar una copia de tus datos.',
      button: 'Descargar mis datos',
      footer: CUSTOMER_FOOTER.es,
    },
    gl: {
      subject: 'A túa exportación de datos',
      heading: 'Os teus datos están listos',
      intro: 'Preme o botón para descargar unha copia dos teus datos.',
      button: 'Descargar os meus datos',
      footer: CUSTOMER_FOOTER.gl,
    },
  },
  order_receipt: {
    es: {
      subject: 'Tu pedido {{orderNumber}} de Bar Praza',
      heading: 'Gracias por tu pedido',
      intro: 'Pedido {{orderNumber}} recogido. Total: {{total}}, IVA incluido.',
      note: 'Este correo no es una factura. Si la necesitas, pídela en el bar con el número del pedido.',
      footer: BAR_FOOTER.es,
    },
    gl: {
      subject: 'O teu pedido {{orderNumber}} de Bar Praza',
      heading: 'Grazas polo teu pedido',
      intro: 'Pedido {{orderNumber}} recollido. Total: {{total}}, IVE incluído.',
      note: 'Este correo non é unha factura. Se a precisas, pídea no bar co número do pedido.',
      footer: BAR_FOOTER.gl,
    },
  },
  invoice_copy: {
    es: {
      subject: 'Tu factura {{number}} de Bar Praza',
      heading: 'Tu factura',
      intro: 'Aquí tienes una copia de la factura {{number}}.',
      button: 'Ver la factura',
      footer: BAR_FOOTER.es,
    },
    gl: {
      subject: 'A túa factura {{number}} de Bar Praza',
      heading: 'A túa factura',
      intro: 'Aquí tes unha copia da factura {{number}}.',
      button: 'Ver a factura',
      footer: BAR_FOOTER.gl,
    },
  },
  gift_card: {
    es: {
      subject: 'Tienes una tarjeta regalo de Bar Praza',
      heading: 'Una tarjeta regalo de {{amount}}',
      intro: 'Usa este código al pagar en la web o enséñalo en el bar.',
      note: 'Válida hasta el {{expires_on}}. Puedes gastarla en varias veces.',
      footer: 'Guarda este correo: quien tenga el código puede usar la tarjeta.',
    },
    gl: {
      subject: 'Tes unha tarxeta regalo de Bar Praza',
      heading: 'Unha tarxeta regalo de {{amount}}',
      intro: 'Usa este código ao pagar na web ou ensínao no bar.',
      note: 'Válida ata o {{expires_on}}. Podes gastala en varias veces.',
      footer: 'Garda este correo: quen teña o código pode usar a tarxeta.',
    },
  },
  reservation_confirmed: {
    es: {
      subject: 'Tu mesa del {{date}} en Bar Praza',
      heading: 'Mesa reservada',
      intro: '{{name}}, te esperamos el {{date}} a las {{time}}. Personas: {{party_size}}.',
      footer: BAR_FOOTER.es,
      sms: 'Bar Praza: {{name}}, tu mesa está reservada el {{date}} a las {{time}}. Personas: {{party_size}}.',
    },
    gl: {
      subject: 'A túa mesa do {{date}} en Bar Praza',
      heading: 'Mesa reservada',
      intro: '{{name}}, agardámoste o {{date}} ás {{time}}. Persoas: {{party_size}}.',
      footer: BAR_FOOTER.gl,
      sms: 'Bar Praza: {{name}}, a túa mesa está reservada o {{date}} ás {{time}}. Persoas: {{party_size}}.',
    },
  },
  reservation_cancelled: {
    es: {
      subject: 'Reserva del {{date}} cancelada',
      heading: 'Reserva cancelada',
      intro: '{{name}}, tu reserva del {{date}} a las {{time}} está cancelada.',
      footer: BAR_FOOTER.es,
      sms: 'Bar Praza: {{name}}, tu reserva del {{date}} a las {{time}} está cancelada.',
    },
    gl: {
      subject: 'Reserva do {{date}} cancelada',
      heading: 'Reserva cancelada',
      intro: '{{name}}, a túa reserva do {{date}} ás {{time}} está cancelada.',
      footer: BAR_FOOTER.gl,
      sms: 'Bar Praza: {{name}}, a túa reserva do {{date}} ás {{time}} está cancelada.',
    },
  },
  waitlist_reopened: {
    es: {
      subject: 'Ya puedes pedir en Bar Praza',
      heading: 'Ya puedes pedir',
      intro: 'Volvemos a aceptar pedidos. Nos pediste que te avisáramos.',
      button: 'Ver la carta',
      footer: 'Solo te avisamos esta vez.',
      sms: 'Bar Praza: ya puedes pedir otra vez. {{url}}',
      push: 'Ya puedes pedir otra vez',
    },
    gl: {
      subject: 'Xa podes pedir en Bar Praza',
      heading: 'Xa podes pedir',
      intro: 'Volvemos aceptar pedidos. Pedíchesnos que te avisásemos.',
      button: 'Ver a carta',
      footer: 'Só te avisamos esta vez.',
      sms: 'Bar Praza: xa podes pedir outra vez. {{url}}',
      push: 'Xa podes pedir outra vez',
    },
  },
} satisfies Record<string, Record<Locale, MessageText>>;

export type MessageName = keyof typeof MESSAGE_TEXTS;
